import type { ArchiveAction } from "./archive-delivery";
import type { PendingArchive } from "./archive-outbox-store";
import type { ArticleSummary } from "./resources";

const commands = {
  Inbox: { target: "Archived", label: "Archive" },
  Archived: { target: "Inbox", label: "Move to Inbox" },
  Trashed: { target: "Inbox", label: "Restore to Inbox" },
} as const;

/** A retry keeps its original target even if the latest feed moved the article.
 * @param summary - Latest verified state of the open article.
 * @param pending - Frozen request after excluding folder moves.
 * @returns Exact lifecycle intent and its visible action.
 */
export function lifecycleChoice(
  summary: ArticleSummary,
  pending?: PendingArchive,
) {
  const item = summary.id;
  if (pending) {
    const { operation: retry, target } = pending;
    const destination = target === "Trashed" ? "Trash" : "Inbox";
    const label =
      target === "Archived" ? "Retry archive" : "Retry move to " + destination;
    return { action: { item, target, retry }, label };
  }
  const { target, label } = commands[summary.lifecycle];
  return { action: { item, target }, label };
}

/** Limit an action to its still-connected control and current presentation.
 * @param button - Button displaying the transition.
 * @param action - Exact article target at render time.
 * @param send - Shared dispatcher for this library.
 */
export function armLifecycle(
  button: HTMLButtonElement,
  action: ArchiveAction,
  send: (action: ArchiveAction) => Promise<void>,
) {
  const click = () => {
    if (!button.isConnected || button.disabled || button.onclick !== click)
      return;
    return send(action);
  };
  button.onclick = click;
  button.title = button.textContent;
}
