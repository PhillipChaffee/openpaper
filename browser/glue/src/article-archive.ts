import type { ArchiveAction } from "./archive-delivery";
import { isMoveTarget } from "./archive-outbox-store";
import { articleMove } from "./article-move";
import { armLifecycle, lifecycleChoice } from "./article-lifecycle";
import type { ArticleSummary } from "./resources";
import type { LibraryView } from "./article-transport";
import type { ArchiveState } from "./folio-edit-head";
import { actions, unavailable } from "./folio-edit-actions";

type Article = { summary: ArticleSummary };
type Names = {
  folio?: boolean;
  queueChanged?: (() => Promise<void>) | undefined;
  title: (id: string) => string;
  folders: () => readonly { id: string; title: string }[];
};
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
      state.tag || state.folder || state.order
        ? { ...state, unavailable: true }
        : state;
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
      notice.hidden =
        !state.unavailable && !state.pending?.item && !state.folder;
      notice.textContent = state.unavailable
        ? unavailable
        : state.pending?.item
          ? pendingNotice(state.pending.item, names)
          : state.folder
            ? state.message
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
  const edits = actions(db, view, {
    paint,
    owner: () => render,
    latest: () => last,
    folio: !!names.folio,
    queueChanged: names.queueChanged,
  });
  const open = (article: Article, before: HTMLElement, tools?: HTMLElement) => {
    render = editButtons(article, before, {
      folders: names.folders,
      send: async (action) => {
        await edits.perform(action, () => true);
      },
      afterTools: tools,
    });
    if (last?.busy) render(last);
    return edits.refresh();
  };
  const close = () => {
    render = undefined;
    void edits.refresh();
  };
  return { notice, open, close, watch, ...edits };
}
