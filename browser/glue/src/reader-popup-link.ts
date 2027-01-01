import {
  inspectReader,
  setReaderLink,
  type ReaderLink,
} from "./extension-reader-link";
import type { ConnectedPendingCapture } from "./connected-capture";
type LinkSnapshot = {
  pending: ConnectedPendingCapture | undefined;
  link: ReaderLink | undefined;
  generation: number;
};
export const changed =
  "The reader or pending article changed. Review the destination and try again.";
export const pendingHelp =
  "Retry or remove the pending copy before switching libraries.";

/** Permit a new sign-in to recover its own queue without redirecting a draft.
 * @param old - Previous reader.
 * @param next - Reader selected for linking.
 * @returns Whether the pending copy has exactly the same destination and epoch.
 */
function sameQueue(old: ReaderLink, next: ReaderLink) {
  return (
    old.origin === next.origin &&
    old.identity.server === next.identity.server &&
    old.identity.account === next.identity.account &&
    old.identity.library === next.identity.library &&
    old.identity.epoch === next.identity.epoch
  );
}

/** Validate the tab a second time after the user has seen its origin.
 * @param db - Extension database.
 * @param snapshot - Destination and version displayed by the popup.
 * @param proposal - User-visible invitation from the first click.
 * @returns Status for the newly linked reader.
 */
export async function confirmReader(
  db: IDBDatabase,
  snapshot: LinkSnapshot,
  proposal: ReaderLink,
) {
  const fresh = await inspectReader();
  if (
    proposal.tabId !== fresh.tabId ||
    proposal.documentId !== fresh.documentId ||
    proposal.origin !== fresh.origin ||
    proposal.marker !== fresh.marker
  )
    throw Error(changed);
  if (snapshot.pending && snapshot.link && !sameQueue(snapshot.link, fresh))
    throw Error(pendingHelp);
  await setReaderLink(db, snapshot.generation, fresh);
  return "Linked. Leave the reader tab open and choose an article in another tab.";
}
