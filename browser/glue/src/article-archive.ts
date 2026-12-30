import { deliverArchive, type ArchiveAction } from "./archive-delivery";
import {
  PendingLibraryEdit,
  readPendingArchive,
  type PendingArchive,
} from "./archive-outbox";
import type { Binding } from "./confirmed";
import type { ArticleSummary } from "./resources";
import { SessionRejected, type SessionIdentity } from "./session";

export type ArchiveView = {
  identity: SessionIdentity;
  binding: Binding;
  active: () => boolean;
  refresh: () => Promise<void>;
  download: () => Promise<boolean>;
  recheck: () => Promise<void>;
};
type ArchiveState = {
  pending?: PendingArchive | undefined;
  busy: boolean;
  unavailable: boolean;
  message: string;
};
type Article = { summary: ArticleSummary };
const unavailable =
  "Could not verify saved article updates. Reopen the library to try again.";
const unconfirmed =
  "Could not confirm the change. Check your connection and download again.";
const inProgress = "Saving the article change…";

/** Check the selected account immediately before each storage or network step.
 * @param view - Selected library and current grant fence.
 * @returns A guard for the transport and local queue.
 */
function guardFor(view: ArchiveView) {
  return () => {
    if (!view.active()) throw Error("Library selection changed.");
  };
}

/** Update the retained reader only from verified resource data.
 * @param db - Browser store.
 * @param view - Selected account and the original view's callbacks.
 * @param action - Exact intent from the clicked control.
 * @returns A status message independent of any untrusted service text.
 */
async function submit(
  db: IDBDatabase,
  view: ArchiveView,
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
      return "Another library edit is pending. Finish that edit before moving this article.";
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

/** Match each retry to the single action the user has actually seen.
 * @param summary - Latest verified state of the article being read.
 * @param pending - Independently validated pending request, if any.
 * @returns An explicit command and accessible button text.
 */
function choice(summary: ArticleSummary, pending?: PendingArchive) {
  const item = summary.id;
  if (pending) {
    const { operation: retry, target } = pending;
    return {
      action: { item, target, retry },
      label: target === "Archived" ? "Retry archive" : "Retry move to Inbox",
    };
  }
  const archived = summary.lifecycle === "Archived";
  const action: ArchiveAction = {
    item,
    target: archived ? "Inbox" : "Archived",
  };
  return { action, label: archived ? "Move to Inbox" : "Archive" };
}

/** Keep the current article open when a confirmation changes its library section.
 * @param article - Row whose summary is updated in place.
 * @param before - Insertion point in the article toolbar.
 * @param send - Explicit user action, never called by a feed or list refresh.
 * @returns Paint callback tied to this one reading session.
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
  const status = document.createElement("div");
  status.className = "article-archive-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-label", "Archive status");
  before.before(button, status);
  return (state: ArchiveState) => {
    const { pending, busy, message } = state;
    const other = pending && pending.item !== article.summary.id;
    button.onclick = null;
    button.hidden = state.unavailable || !!other;
    button.disabled = true;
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
    const { action, label } = choice(article.summary, pending);
    button.textContent = label;
    if (pending)
      status.textContent = "Confirmation is pending. Retry to check this move.";
    button.disabled = false;
    const click = () => {
      if (!button.isConnected || button.disabled || button.onclick !== click)
        return;
      return send(action);
    };
    button.onclick = click;
  };
}

/** Coordinate one pending operation across the article list and the open article.
 * @param db - Authoritative reader store.
 * @param view - Live account controls owned by this selected replica.
 * @param title - Lookup restricted to the current verified library.
 * @returns A list notice, article toolbar and refresh function.
 */
export function articleArchive(
  db: IDBDatabase,
  view: ArchiveView,
  title: (id: string) => string,
) {
  const notice = document.createElement("p");
  notice.className = "article-archive-notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;
  let render: ReturnType<typeof archiveButton> | undefined;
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
      notice.textContent = pending
        ? "A move is pending for “" +
          title(pending.item) +
          "”. Open it in Inbox or Archive to retry."
        : "";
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
  const open = (article: Article, before: HTMLElement) => {
    render = archiveButton(article, before, send);
    if (busy) render({ message: inProgress, busy, unavailable: false });
    return refresh();
  };
  const close = () => {
    render = undefined;
    void refresh();
  };
  return { notice, refresh, open, close };
}
