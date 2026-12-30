import {
  articleTransport,
  guardFor,
  type LibraryView,
} from "./article-transport";
import { confirmFolder, readPendingFolder } from "./folder-outbox";

/**
 * Send just the verified original operation selected by the user. A stale
 * button in a second tab cannot authorize sending the new queue head.
 * @param db - Browser store with the original command receipt.
 * @param view - Independently selected account, device and session grant.
 * @param operation - Operation that was shown before the click.
 * @returns Whether this operation received a verified terminal response.
 */
export async function deliverFolder(
  db: IDBDatabase,
  view: LibraryView,
  operation: string,
) {
  const { binding, identity } = view;
  const { guard, send } = await articleTransport(
    { binding, identity, check: guardFor(view) },
    "Folder update timed out.",
  );
  const pending = await readPendingFolder(db, binding, guard);
  guard();
  if (pending?.operation !== operation) return false;
  const replyBytes = await send("/v1/mutations", pending.bytes);
  guard();
  await confirmFolder(db, binding, { operation, guard, replyBytes });
  return true;
}
