import {
  confirmArchive,
  readPendingArchive,
  stageArchive,
  type ArchiveTarget,
} from "./archive-outbox";
import { articleTransport, type ArticleSession } from "./article-transport";

export type ArchiveAction = Readonly<{
  item: string;
  target: ArchiveTarget;
  retry?: string;
}>;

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
  const { item, target, retry } = action;
  const { binding } = session;
  const { guard, send } = await articleTransport(
    session,
    "Article update timed out.",
  );
  const pending =
    retry === undefined
      ? await stageArchive(db, binding, { item, target, guard })
      : await readPendingArchive(db, binding, guard);
  guard();
  if (
    !pending ||
    pending.item !== item ||
    pending.target !== target ||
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
