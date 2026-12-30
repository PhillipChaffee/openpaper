import { deliverArchive, type ArchiveAction } from "./archive-delivery";
import { isMoveTarget } from "./archive-outbox-store";
import { articleMove } from "./article-move";
import { armLifecycle, lifecycleChoice } from "./article-lifecycle";
import {
  PendingLibraryEdit,
  readPendingArchive,
  type PendingArchive,
} from "./archive-outbox";
import type { ArticleSummary } from "./resources";
import { SessionRejected } from "./session";
import { guardFor, type LibraryView } from "./article-transport";
type ArchiveState = {
  pending?: PendingArchive | undefined;
  busy: boolean;
  unavailable: boolean;
  message: string;
};
type Article = { summary: ArticleSummary };
type Names = {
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
 * @param action - Exact intent from the clicked control.
 * @returns A status message independent of any untrusted service text.
 */
async function submit(
  db: IDBDatabase,
  view: LibraryView,
  action: ArchiveAction,
) {
  const { identity, binding, active } = view;
  let outcome;
  try {
    outcome = await deliverArchive(
      db,
      { identity, binding, check: guardFor(view) },
      action,
    );
  } catch (error) {
    if (error instanceof SessionRejected && active()) await view.recheck();
    if (error instanceof PendingLibraryEdit)
      return "Another library edit is pending. Check Library settings for a folder waiting to sync.";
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
 * @param actions.secondary - Insertion point for the less frequent filing actions.
 * @param actions.folders - Folders of this verified replica.
 * @param actions.send - Explicit user action.
 * @returns A renderer for this article's controls.
 */
function editButtons(
  article: Article,
  before: HTMLElement,
  actions: {
    secondary: HTMLElement;
    folders: Names["folders"];
    send: (action: ArchiveAction) => Promise<void>;
  },
) {
  const archive = archiveButton(article, before, actions.send);
  if (actions.secondary !== before) actions.secondary.before(archive.trash);
  const move = articleMove(
    actions.secondary,
    { article, folders: actions.folders },
    actions.send,
  );
  const controls = [archive.button, archive.trash, move.select, move.button];
  let displaced: HTMLElement | undefined;
  return (state: ArchiveState) => {
    const focused = controls.find((node) => node === document.activeElement);
    const previous = focused ?? displaced;
    archive.paint(state);
    move.paint(state);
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
 * @param pending - The last unconfirmed edit in this library.
 * @param names - Lookups for the confirmed library.
 * @returns Instructions using the item's display title.
 */
function pendingNotice(pending: PendingArchive, names: Names) {
  const help = names.folders().length
    ? "Choose All folders, then check Inbox, Archive or Trash to retry."
    : "Open it in Inbox, Archive or Trash to retry.";
  return "A move is pending for “" + names.title(pending.item) + "”. " + help;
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
  const notice = document.createElement("p");
  notice.className = "article-archive-notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;
  let render: ReturnType<typeof editButtons> | undefined;
  let version = 0;
  let busy = false;
  const refresh = async (message = "") => {
    const revision = ++version;
    if (busy || !view.active()) return;
    try {
      const pending = await readPendingArchive(
        db,
        view.binding,
        guardFor(view),
      );
      if (revision !== version || !view.active()) return;
      notice.hidden = !pending;
      notice.textContent = pending ? pendingNotice(pending, names) : "";
      render?.({ pending, message, busy, unavailable: false });
    } catch {
      if (revision !== version || !view.active()) return;
      notice.hidden = false;
      notice.textContent = unavailable;
      render?.({ message: unavailable, busy, unavailable: true });
    }
  };
  const send = async (action: ArchiveAction) => {
    if (busy || !view.active()) return;
    busy = true;
    ++version;
    const owner = render;
    render?.({ message: inProgress, busy, unavailable: false });
    const message = await submit(db, view, action).catch(() => unconfirmed);
    busy = false;
    await refresh(render === owner ? message : "");
  };
  const open = (article: Article, before: HTMLElement, secondary = before) => {
    render = editButtons(article, before, {
      folders: names.folders,
      send,
      secondary,
    });
    if (busy) render({ message: inProgress, busy, unavailable: false });
    return refresh();
  };
  const close = () => {
    render = undefined;
    void refresh();
  };
  return { notice, refresh, open, close };
}
