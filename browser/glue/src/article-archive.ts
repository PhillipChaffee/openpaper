import { deliverArchive, type ArchiveAction } from "./archive-delivery";
import { isMoveTarget, StaleArticleSelection } from "./archive-outbox-store";
import { articleMove } from "./article-move";
import { armLifecycle, lifecycleChoice } from "./article-lifecycle";
import { PendingLibraryEdit, readPendingArchive } from "./archive-outbox";
import type { ArticleSummary } from "./resources";
import { SessionRejected } from "./session";
import { guardFor, type LibraryView } from "./article-transport";
import { folioEditHead, checked, type ArchiveState } from "./folio-edit-head";
import { submitArticleTag, type TagSubmission } from "./article-tag-action";
type Article = { summary: ArticleSummary };
type Names = {
  folio?: boolean;
  title: (id: string) => string;
  folders: () => readonly { id: string; title: string }[];
};
const unavailable =
  "Could not verify saved article updates. Reopen the library to try again.";
const unconfirmed =
  "Could not confirm the change. Check your connection and download again.";
const inProgress = "Saving the article change…";

/** Update the retained reader only from verified resource data.
 * @param db - Browser store.
 * @param view - Selected account and the original view's callbacks.
 * @param request - Displayed action and its ownership check.
 * @param request.action - Exact intent from the clicked control.
 * @param request.current - Additional guard for a displayed selection.
 * @returns A status message independent of any untrusted service text.
 */
async function submit(
  db: IDBDatabase,
  view: LibraryView,
  request: { action: ArchiveAction; current: () => boolean },
) {
  const { identity, binding, active } = view;
  const { action, current } = request;
  let outcome;
  try {
    outcome = await deliverArchive(
      db,
      {
        identity,
        binding,
        check: guardFor({ ...view, active: () => active() && current() }),
      },
      action,
    );
  } catch (error) {
    if (error instanceof SessionRejected && active()) await view.recheck();
    if (error instanceof StaleArticleSelection) return error.message;
    if (error instanceof PendingLibraryEdit)
      return "Another library edit is pending. Check the list and Library settings.";
    return unconfirmed;
  } finally {
    if (active()) await view.refresh();
  }
  if (!active()) return "";
  const updated = await view.download();
  if (outcome === "RejectedDeleted" || outcome === "RejectedInvalidState")
    return "The server declined this change. Check the latest copy of the article.";
  return updated
    ? ""
    : "Change saved. Download again to see the latest library.";
}

/** Keep the current article open when a confirmation changes its library section.
 * @param article - Row whose summary is updated in place.
 * @param before - Insertion point in the article toolbar.
 * @param send - Explicit user action, never called by a feed or list refresh.
 * @returns The lifecycle button, shared status and current render callback.
 */
function archiveButton(
  article: Article,
  before: HTMLElement,
  send: (action: ArchiveAction) => Promise<void>,
) {
  const button = document.createElement("button");
  button.className = "article-archive";
  button.type = "button";
  button.hidden = true;
  const trash = document.createElement("button");
  trash.className = "article-trash";
  trash.type = "button";
  trash.textContent = "Move to Trash";
  trash.hidden = true;
  const status = document.createElement("div");
  status.className = "article-archive-status";
  status.tabIndex = -1;
  status.setAttribute("role", "status");
  status.setAttribute("aria-label", "Article update status");
  before.before(button, trash, status);
  const paint = (state: ArchiveState) => {
    const { pending, busy, message } = state;
    const other = pending && pending.item !== article.summary.id;
    button.onclick = null;
    trash.onclick = null;
    trash.hidden =
      state.unavailable || !!pending || article.summary.lifecycle === "Trashed";
    trash.disabled = busy || trash.hidden;
    button.hidden = state.unavailable || !!other;
    button.disabled = busy || button.hidden;
    status.textContent = message;
    if (other) {
      status.textContent =
        "Another article has a pending move. Return to the list to find it.";
      return;
    }
    if (state.unavailable || busy) {
      if (busy && !button.textContent) button.hidden = true;
      return;
    }
    if (pending && isMoveTarget(pending.target)) {
      button.hidden = true;
      button.disabled = true;
      status.textContent = "Confirmation is pending. Retry this folder move.";
      return;
    }
    const { action, label } = lifecycleChoice(article.summary, pending);
    button.textContent = label;
    if (pending)
      status.textContent = "Confirmation is pending. Retry to check this move.";
    armLifecycle(button, action, send);
    if (!trash.hidden)
      armLifecycle(
        trash,
        { item: article.summary.id, target: "Trashed" },
        send,
      );
  };
  return { button, trash, status, paint };
}

/** Attach both actions to a single reading session and pending state.
 * @param article - Live row in the library.
 * @param before - Insertion point in the article toolbar.
 * @param actions - Source of destinations and shared delivery action.
 * @param actions.afterTools - Last reading tool before Folio filing actions.
 * @param actions.folders - Folders of this verified replica.
 * @param actions.send - Explicit user action.
 * @returns A renderer for this article's controls.
 */
function editButtons(
  article: Article,
  before: HTMLElement,
  actions: {
    afterTools: HTMLElement | undefined;
    folders: Names["folders"];
    send: (action: ArchiveAction) => Promise<void>;
  },
) {
  const archive = archiveButton(article, before, actions.send);
  const move = articleMove(
    before,
    { article, folders: actions.folders },
    actions.send,
  );
  actions.afterTools?.after(archive.trash, move.group);
  const controls = [archive.button, archive.trash, move.select, move.button];
  let displaced: HTMLElement | undefined;
  return (state: ArchiveState) => {
    const focused = controls.find((node) => node === document.activeElement);
    const previous = focused ?? displaced;
    const filing =
      state.tag || state.folder ? { ...state, unavailable: true } : state;
    archive.paint(filing);
    move.paint(filing);
    displaced = state.busy ? previous : undefined;
    if (state.busy || !previous?.isConnected) return;
    restoreFocus(previous, archive, move);
  };
}

/** Keep focus on an available action unless the reader already moved away.
 * @param previous - Button or picker focused before repaint.
 * @param archive - Current lifecycle controls and live status.
 * @param move - Current destination controls.
 */
function restoreFocus(
  previous: HTMLElement,
  archive: ReturnType<typeof archiveButton>,
  move: ReturnType<typeof articleMove>,
) {
  if (
    document.activeElement !== previous &&
    document.activeElement !== document.body
  )
    return;
  const fallback = archive.button.hidden ? archive.status : archive.button;
  const placement = move.button.disabled ? move.select : move.button;
  if (previous === archive.trash && !archive.trash.hidden)
    archive.trash.focus();
  else if (previous === archive.button || previous === archive.trash)
    (archive.button.hidden && !move.group.hidden
      ? placement
      : fallback
    ).focus();
  else if (move.group.hidden) fallback.focus();
  else if (previous === move.select && !move.select.disabled)
    move.select.focus();
  else placement.focus();
}

/** Direct the reader to a pending change even if the current folder hides it.
 * @param item - The article with the last unconfirmed edit.
 * @param names - Lookups for the confirmed library.
 * @returns Instructions using the item's display title.
 */
function pendingNotice(item: string, names: Names) {
  const help = names.folders().length
    ? "Choose All folders, then check Inbox, Archive or Trash to retry."
    : "Open it in Inbox, Archive or Trash to retry.";
  return "A move is pending for “" + names.title(item) + "”. " + help;
}

/** Share one checked queue result with both the ordinary notice and the installed list.
 * @param names - Display titles and folders from this account.
 * @returns Live notice and list subscription.
 */
function archiveStatus(names: Names) {
  const notice = document.createElement("p");
  notice.className = "article-archive-notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;

  const listeners = new Set<(state: ArchiveState) => void>();
  const watch = (paint: (state: ArchiveState) => void) => {
    listeners.add(paint);
  };
  const paint = (state: ArchiveState) => {
    for (const listener of listeners) listener(state);
    if (!state.busy) {
      notice.hidden = !state.unavailable && !state.pending?.item;
      notice.textContent = state.unavailable
        ? unavailable
        : state.pending?.item
          ? pendingNotice(state.pending.item, names)
          : "";
    }
  };
  return { watch, paint, notice };
}

/** Coordinate one pending operation across the article list and the open article.
 * @param db - Authoritative reader store.
 * @param view - Live account controls owned by this selected replica.
 * @param names - Lookups restricted to the current verified library.
 * @returns A list notice, article toolbar and refresh function.
 */
export function articleArchive(
  db: IDBDatabase,
  view: LibraryView,
  names: Names,
) {
  let render: ReturnType<typeof editButtons> | undefined;
  const { watch, paint: show, notice } = archiveStatus(names);
  let last: ArchiveState | undefined;
  const paint = (state: ArchiveState) => {
    last = state;
    show(state);
    render?.(state);
  };
  const { refresh, performTag, perform } = actions(db, view, {
    paint,
    owner: () => render,
    latest: () => last,
    folio: !!names.folio,
  });
  const open = (article: Article, before: HTMLElement, tools?: HTMLElement) => {
    render = editButtons(article, before, {
      folders: names.folders,
      send: async (action) => {
        await perform(action, () => true);
      },
      afterTools: tools,
    });
    if (last?.busy) render(last);
    return refresh();
  };
  const close = () => {
    render = undefined;
    void refresh();
  };
  return { notice, refresh, open, close, watch, perform, performTag };
}

type Coordinator = {
  paint: (state: ArchiveState) => void;
  owner: () => ReturnType<typeof editButtons> | undefined;
  latest: () => ArchiveState | undefined;
  folio: boolean;
};
/** Serialize all explicit reader and list actions through one busy state.
 * @param db - Local store owning the ordered queue.
 * @param view - Live selection and delivery callbacks.
 * @param ui - Current presentation with its article lifetime.
 * @returns Passive queue check and explicit dispatchers.
 */
function actions(db: IDBDatabase, view: LibraryView, ui: Coordinator) {
  const { paint } = ui;
  let version = 0;
  let busy = false;
  const refresh = async (message = "") => {
    const revision = ++version;
    if (busy || !view.active()) return;
    try {
      const read = ui.folio ? folioEditHead : readPendingArchive;
      const head = await read(db, view.binding, guardFor(view));
      if (revision !== version || !view.active()) return;
      paint(checked(head, message));
    } catch {
      if (revision !== version || !view.active()) return;
      paint({ message: unavailable, busy, unavailable: true });
    }
  };
  const performTag = async (
    request: TagSubmission,
    reload?: () => Promise<boolean>,
  ) => {
    if (busy || !view.active() || !request.current()) return;
    busy = true;
    ++version;
    const message = "Saving the tag change…";
    paint({ ...ui.latest(), busy, unavailable: false, message });
    try {
      const result = await submitArticleTag(db, view, request);
      if (result.confirmed && reload && !(await reload().catch(() => false)))
        result.message += " Download again to see the saved name.";
      return result;
    } finally {
      busy = false;
      await refresh();
    }
  };
  const perform = async (action: ArchiveAction, current: () => boolean) => {
    const last = ui.latest();
    if (busy || last?.tag || last?.folder || !view.active() || !current())
      return;
    busy = true;
    ++version;
    const owner = ui.owner();
    paint({ message: inProgress, busy, unavailable: false });
    const message = await submit(db, view, { action, current }).catch(
      () => unconfirmed,
    );
    busy = false;
    await refresh(ui.owner() === owner ? message : "");
    return message;
  };
  return { refresh, performTag, perform };
}
