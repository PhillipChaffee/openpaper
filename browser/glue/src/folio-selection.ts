import type { articleArchive } from "./article-archive";
import type { folioControls } from "./folio-controls";
import type { ArchiveAction } from "./archive-delivery";
import { confirmedScope, type Binding } from "./confirmed";
import type { articleLibraryRows, LibraryRow } from "./article-library";
import {
  command,
  groupRecovery,
  selectionActions,
} from "./folio-selection-actions";
import { storyGesture, selectionNavigation } from "./folio-selection-gesture";
import { displayTitle } from "./resources";
import { label } from "./reading-controls";

type Library = ReturnType<typeof articleLibraryRows>;
type Folio = ReturnType<typeof folioControls>;
type Source = {
  library: Library;
  archive: ReturnType<typeof articleArchive>;
  current: () => boolean;
  fallback: () => HTMLElement;
  panel: HTMLElement;
  list: HTMLElement;
};
type Story = { entry: LibraryRow; button: HTMLButtonElement };
type Draft = {
  shown: Story[];
  snapshot: string;
  selected: Set<Story>;
  origin: HTMLButtonElement;
  anchor?: Story | undefined;
};
const ariaLabel = "aria-label";
const pressed = "aria-pressed";

/** Read in DOM order, with the same hidden predicate used by search and the local filters.
 * @param library - Current confirmed rows and their native controls.
 * @param stories - Stable story buttons indexed by their list element.
 * @returns Visible stories and the display state to compare immediately before dispatch.
 */
function visible(library: Library, stories: Map<Element, Story>) {
  const shown: Story[] = [];
  for (const row of Array.from(library.rows.children)) {
    const story = stories.get(row);
    if (story && !story.entry.row.hidden) shown.push(story);
  }
  const snapshot = JSON.stringify([
    location.hash,
    library.folder.value,
    library.order.value,
    library.tags?.select.value,
    library.tags?.revision,
    library.folders(),
    shown.map((s) => s.entry.summary),
  ]);
  return { shown, snapshot };
}

/** Toggle the contiguous displayed range without including filtered stories.
 * @param draft - Selection anchored to this exact ordered snapshot.
 * @param story - Clicked native story button.
 * @param range - Shift modifier at activation.
 */
function toggle(draft: Draft, story: Story, range: boolean) {
  const { shown, selected } = draft;
  const end = shown.indexOf(story);
  if (end < 0) return;
  const start = range && draft.anchor ? shown.indexOf(draft.anchor) : end;
  const remove = selected.has(story);
  for (const item of shown.slice(
    Math.min(start, end),
    Math.max(start, end) + 1,
  )) {
    if (remove) selected.delete(item);
    else selected.add(item);
  }
  draft.anchor = story;
}

/** Create the extra row only while selecting. The trigger shares the existing sort row.
 * @param send - Explicit submission callback.
 * @returns Selection controls in tab order.
 */
function toolbar(send: (action: ArchiveAction) => Promise<void>) {
  const start = command("Select");
  start.className = "folio-select";
  start.setAttribute(ariaLabel, "Select articles");
  start.disabled = true;
  const bar = document.createElement("div");
  bar.className = "folio-selection";
  bar.setAttribute("role", "group");
  bar.setAttribute(ariaLabel, "Selected articles");
  bar.hidden = true;
  const all = command("Select all shown");
  const clear = command("Clear selection");
  const cancel = command("Cancel");
  const actions = selectionActions(send);
  bar.append(actions.count, all, clear, cancel, ...actions.elements);
  const status = label("div", "");
  status.className = "folio-selection-status";
  status.tabIndex = -1;
  status.setAttribute("role", "status");
  status.setAttribute(ariaLabel, "Selection status");
  return { start, bar, status, all, clear, cancel, actions };
}

type Surface = Pick<Source, "library" | "panel" | "list"> & {
  controls: { input: HTMLInputElement };
  archive: Source["archive"] | undefined;
  folio: Folio | undefined;
  notes: { element: HTMLElement } | undefined;
  tags?: { leave: (() => void) | undefined } | undefined;
};

/** Coordinate reversible row choices separately from confirmed library membership.
 * @param surface - Current reader and its retained story controls.
 * @param active - Current account and verified library guard.
 * @param selection - Mounted reader and its signed-in editing session.
 * @param selection.binding - Confirmed source used for the story list.
 * @param selection.archive - Editing session sharing that same confirmed source.
 * @returns Hooks for asynchronous reads and changes to the current shelf.
 */
export function folioSelection(
  surface: Surface,
  active: () => boolean,
  selection: { binding: Binding; archive?: { binding: Binding } | undefined },
) {
  const { archive, folio, notes, list } = surface;
  if (!archive || !folio || !notes) return undefined;
  const scope = JSON.stringify(confirmedScope(selection.binding));
  const current = () =>
    list.isConnected &&
    notes.element.hidden &&
    active() &&
    !!selection.archive &&
    scope === JSON.stringify(confirmedScope(selection.binding)) &&
    scope === JSON.stringify(confirmedScope(selection.archive.binding));
  const fallback = () =>
    folio.group.getClientRects().length ? folio.group : surface.controls.input;
  const state = selectionState({ ...surface, archive, current, fallback });
  const { controls, read, cancel, stories, source } = state;
  const update = selectionEvents(state, folio);
  const refresh = (failed = false) => {
    controls.start.disabled =
      state.blocked ||
      !state.ready ||
      !Array.from(stories.values()).some((s) => !s.entry.row.hidden);
    if (!state.draft) return;
    const invalid = failed || state.blocked || !current();
    if (invalid || state.draft.snapshot !== read().snapshot)
      cancel(controls.bar.contains(document.activeElement));
  };
  archive.watch(({ busy, unavailable, pending, tag, folder }) => {
    state.blocked = Boolean(busy || unavailable || pending || tag || folder);
    state.recovery.paint(pending);
    refresh();
  });
  const leave = () => {
    state.revision++;
    controls.status.textContent = "";
    state.recovery.renew();
    surface.tags?.leave?.();
    cancel(false);
  };
  selectionNavigation(source, cancel, leave);
  return {
    leave,
    onChange: (render: () => void) => () => {
      leave();
      render();
    },
    render: () => {
      if (stories.size !== source.library.displayed.size) update();
      refresh();
    },
    verify: (phase: "checking" | "ready" | "failed") => {
      state.ready = phase === "ready";
      refresh(phase === "failed");
      controls.actions.ready(state.ready);
    },
  };
}

/** Restore keyboard context after the selected controls retire.
 * @param start - Selection trigger on the current shelf.
 * @param origin - Control where this draft began.
 * @param fallback - Visible shelf navigation or compact search input when selection is unavailable.
 */
function returnFocus(
  start: HTMLButtonElement,
  origin: HTMLButtonElement,
  fallback: () => HTMLElement,
) {
  if (!document.hasFocus()) return;
  const target = origin.getClientRects().length ? origin : start;
  (start.disabled ? fallback() : target).focus({ preventScroll: true });
}

/** Capture the display state and check it again throughout dispatch.
 * @param source - Shared article coordinator and live view.
 * @returns Draft selection and retained controls for this library.
 */
function selectionState(source: Source) {
  const { library, archive, current } = source;
  const stories = new Map<Element, Story>();
  const read = () => visible(library, stories);
  const send = async (action: ArchiveAction) => {
    const snapshot = state.draft?.snapshot;
    if (!action.retry && (!snapshot || state.blocked || !state.ready)) return;
    const version = state.revision;
    const valid = () =>
      current() &&
      version === state.revision &&
      (!snapshot || (state.ready && snapshot === read().snapshot));
    if (!valid()) return;
    status.textContent = "Saving changes…";
    status.focus();
    const message = await archive.perform(action, valid);
    if (!current() || version !== state.revision || message === undefined)
      return;
    status.textContent = message || "Changes saved.";
  };
  const controls = toolbar(send);
  const { start, status, bar, actions } = controls;
  const recovery = groupRecovery(
    {
      title: (id) =>
        displayTitle(library.displayed.get(id)?.summary.title ?? null),
      folders: library.folders,
    },
    send,
  );
  library.rows.before(recovery.notice, status, bar);
  const cancel = (focus: boolean) => {
    const old = state.draft;
    if (!old) return;
    state.draft = undefined;
    for (const story of old.shown) story.button.removeAttribute(pressed);
    bar.hidden = true;
    start.hidden = false;
    actions.reset();
    if (focus && current()) returnFocus(start, old.origin, source.fallback);
  };
  const state = {
    current,
    read,
    controls,
    cancel,
    stories,
    source,
    recovery,
    ready: false,
    blocked: true,
    revision: 0,
    draft: undefined as Draft | undefined,
  };
  return state;
}

type Context = ReturnType<typeof selectionState>;

/** Bind stable native buttons once, then repaint only reversible selection state.
 * @param state - Current selection and its owning view.
 * @param folio - Responsive library controls that position the selection trigger.
 * @returns Registration callback for newly reconciled rows.
 */
function selectionEvents(state: Context, folio: Folio) {
  const { start, status, bar, actions, all, clear, cancel } = state.controls;
  const paint = (draft: Draft) => {
    const { selected, shown } = draft;
    const chosen = shown.filter((s) => selected.has(s));
    for (const story of shown)
      story.button.setAttribute(pressed, String(selected.has(story)));
    clear.disabled = !selected.size;
    all.disabled = selected.size === shown.length;
    actions.update(
      chosen.map((s) => s.entry.summary),
      state.source.library.folders(),
    );
  };
  const begin = (story?: Story) => {
    if (start.disabled || state.draft || !state.current()) return false;
    const view = state.read();
    if (story && !view.shown.includes(story)) return false;
    status.textContent = "";
    start.hidden = true;
    bar.hidden = false;
    const draft: Draft = {
      ...view,
      origin: story?.button ?? start,
      selected: new Set(),
    };
    state.draft = draft;
    if (story) toggle(draft, story, false);
    paint(draft);
    if (story) story.button.focus({ preventScroll: true });
    else all.focus();
    return true;
  };
  folio.placeSelection(start, state.source.library.orderAnchor);
  start.onclick = () => begin();
  cancel.onclick = () => {
    state.cancel(true);
  };
  const setAll = (value: boolean) => {
    const { draft } = state;
    if (!draft) return;
    draft.anchor = undefined;
    draft.selected = new Set(value ? draft.shown : []);
    paint(draft);
    (value ? clear : all).focus();
  };
  all.onclick = () => {
    setAll(true);
  };
  clear.onclick = () => {
    setAll(false);
  };
  return bindStories(state, begin, paint);
}

/** Attach touch and keyboard handling to each arriving row once.
 * @param state - Current library and draft.
 * @param begin - Start selection with a pressed story.
 * @param paint - Update the displayed selection after a click.
 * @returns Reconciler for new story buttons.
 */
function bindStories(
  state: Context,
  begin: (story: Story) => boolean,
  paint: (draft: Draft) => void,
) {
  return () => {
    for (const entry of state.source.library.displayed.values()) {
      if (state.stories.has(entry.row)) continue;
      const button = entry.row.querySelector("button");
      if (!button) continue;
      const story = { entry, button };
      state.stories.set(entry.row, story);
      storyGesture(button, {
        hold: () => begin(story),
        selecting: () => !!state.draft,
        toggle: (shift) => {
          if (!state.draft || !state.current()) return;
          toggle(state.draft, story, shift);
          paint(state.draft);
        },
      });
    }
  };
}
