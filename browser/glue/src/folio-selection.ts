import type { ArchiveState, articleArchive } from "./article-archive";
import type { ArchiveAction } from "./archive-delivery";
import type { articleLibraryRows, LibraryRow } from "./article-library";
import {
  command,
  groupRecovery,
  selectionActions,
} from "./folio-selection-actions";
import { storyGesture } from "./folio-selection-gesture";
import { displayTitle } from "./resources";
import { label } from "./reading-controls";

type Library = ReturnType<typeof articleLibraryRows>;
type Source = {
  library: Library;
  archive: ReturnType<typeof articleArchive>;
  current: () => boolean;
  fallback: HTMLElement;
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
 * @param order - Sort control sharing a row with the selection trigger.
 * @param send - Explicit submission callback.
 * @returns Selection controls in tab order.
 */
function toolbar(
  order: HTMLElement,
  send: (action: ArchiveAction) => Promise<void>,
) {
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
  order.after(start);
  return { start, bar, status, all, clear, cancel, actions };
}

/** Retire the active presentation on navigation and restore focus on cancellation.
 * @param source - Retained library route and its owning panel.
 * @param cancel - End selection and optionally return to its original focus.
 */
function navigation(source: Source, cancel: (focus: boolean) => void) {
  const { list, panel } = source;
  list.onkeydown = (event) => {
    if (event.key === "Escape" && !event.defaultPrevented) cancel(true);
  };
  const leave = () => {
    cancel(false);
  };
  window.addEventListener("hashchange", leave);
  const observer = new MutationObserver(() => {
    if (list.isConnected) return;
    leave();
    if (panel.isConnected) return;
    observer.disconnect();
    window.removeEventListener("hashchange", leave);
  });
  observer.observe(document.body, { subtree: true, childList: true });
}

type Surface = {
  library: Library;
  panel: HTMLElement;
  list: HTMLElement;
  archive: Source["archive"] | undefined;
  folio: { group: HTMLElement } | undefined;
  notes: { element: HTMLElement } | undefined;
};

/** Coordinate reversible row choices separately from confirmed library membership.
 * @param surface - Current reader and its retained story controls.
 * @param active - Current account and verified library guard.
 * @returns Hooks for asynchronous reads and changes to the current shelf.
 */
export function folioSelection(surface: Surface, active: () => boolean) {
  const { archive, folio, notes, list } = surface;
  if (!archive || !folio || !notes) return undefined;
  const current = () => list.isConnected && notes.element.hidden && active();
  const source = { ...surface, archive, current, fallback: folio.group };
  const state = selectionState(source);
  const { controls, read, cancel, stories } = state;
  const update = selectionEvents(state);
  const refresh = () => {
    controls.start.disabled =
      state.blocked ||
      !state.ready ||
      !Array.from(stories.values()).some((s) => !s.entry.row.hidden);
    if (
      state.draft &&
      (controls.start.disabled || state.draft.snapshot !== read().snapshot)
    )
      cancel(controls.bar.contains(document.activeElement));
  };
  archive.watch((queue: ArchiveState) => {
    state.blocked = queue.busy || queue.unavailable || !!queue.pending;
    state.recovery.paint(queue.pending);
    refresh();
  });
  const leave = () => {
    state.revision++;
    cancel(false);
  };
  navigation(source, (focus) => {
    if (focus) cancel(true);
    else leave();
  });
  const { order } = source.library;
  const reorder = order.onchange;
  order.onchange = (event) => {
    leave();
    reorder?.call(order, event);
  };
  return {
    onChange: (render: () => void) => () => {
      leave();
      render();
    },
    render: () => {
      if (stories.size !== source.library.displayed.size) update();
      refresh();
    },
    ready: (value: boolean) => {
      state.ready = value;
      refresh();
    },
  };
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
    if (!current() || message === undefined) return;
    status.textContent = message || "Changes saved.";
  };
  const controls = toolbar(library.orderAnchor, send);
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
    if (focus && current())
      (start.disabled ? source.fallback : old.origin).focus();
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
 * @returns Registration callback for newly reconciled rows.
 */
function selectionEvents(state: Context) {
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
