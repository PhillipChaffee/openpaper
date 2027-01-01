import {
  confirmArchive,
  readPendingArchive,
  stageArchive,
} from "./archive-outbox";
import { articleTransport, type ArticleSession } from "./article-transport";
import {
  archiveChoice,
  selection,
  type ArchiveChoice,
  type ArchiveSelection,
} from "./archive-outbox-store";

export type ArchiveAction = ArchiveSelection & Readonly<{ retry?: string }>;

/** Match both the representation and order shown when the user chose the action.
 * @param choice - Snapshot taken before session verification.
 * @param pending - Independently verified durable selection.
 * @returns Whether the displayed target and complete selection still match.
 */
function matches(choice: ArchiveChoice, pending: ArchiveChoice) {
  if (choice.target !== pending.target) return false;
  if (!choice.items) return choice.item === pending.item;
  const saved = pending.items;
  return (
    saved?.length === choice.items.length &&
    choice.items.every((id, index) => id === saved[index])
  );
}

/**
 * Send one explicitly chosen transition after verifying the selected device.
 * A Retry button can only deliver its original operation, even if another tab
 * replaced the pending edit while this tab was checking the session.
 * @param db - Reader database containing the immutable receipts.
 * @param session - Signed-in replica and the owning view's liveness check.
 * @param action - Displayed item, destination and optional retry operation.
 * @returns Verified terminal outcome. The resource feed owns the visible state.
 */
export async function deliverArchive(
  db: IDBDatabase,
  session: ArticleSession,
  action: ArchiveAction,
) {
  const { retry } = action;
  if (retry !== undefined && (typeof retry !== "string" || !retry))
    throw Error("Invalid retry operation.");
  const choice = archiveChoice(action, retry);
  const displayed =
    retry === undefined ? structuredClone(action.displayed) : undefined;
  const { binding } = session;
  const { check } = selection(binding, session.check);
  const { guard, send } = await articleTransport(
    {
      ...session,
      binding: structuredClone(binding),
      identity: { ...session.identity },
      check,
    },
    "Article update timed out.",
  );
  const pending =
    retry === undefined
      ? await stageArchive(db, binding, { ...choice, displayed, guard })
      : await readPendingArchive(db, binding, guard);
  guard();
  if (
    !pending ||
    !matches(choice, pending) ||
    (retry !== undefined && pending.operation !== retry)
  )
    throw Error("The pending article update changed.");
  const replyBytes = await send("/v2/mutations", pending.bytes);
  guard();
  return confirmArchive(db, binding, {
    operation: pending.operation,
    replyBytes,
    guard,
  });
}
