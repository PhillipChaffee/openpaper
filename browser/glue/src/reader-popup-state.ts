import { isCaptureTagFiling } from "./connected-capture-tags";
import { readPendingCheckpoint } from "./connected-capture";
import { readerView } from "./reader-popup-delivery";
import {
  readerSetting,
  readerInvitationMatches,
} from "./extension-reader-link";
import { changed } from "./reader-popup-link";

/** Read both the current link and the frozen draft without delivering anything.
 * @param panel - Popup owning the reader controls.
 * @param db - Extension profile database.
 * @param checkInvitation - Check the live document only when offering or starting an explicit filing action.
 * @returns Destination, pending identity and availability of fresh Archive filing.
 */
export async function readPopupState(
  panel: HTMLElement,
  db: IDBDatabase,
  checkInvitation: boolean,
) {
  const { generation, link } = await readerSetting(db);
  const view = link && readerView(panel, link);
  let queue = view
    ? await readPendingCheckpoint(db, view)
    : { generation: 0, pending: undefined };
  let invited = false;
  if (checkInvitation && link && view && !queue.pending) {
    invited = await readerInvitationMatches(link);
    if ((await readerSetting(db)).generation !== generation)
      throw Error(changed);
    queue = await readPendingCheckpoint(db, view);
  }
  return {
    generation,
    link,
    pending: queue.pending,
    queueGeneration: queue.generation,
    filingAvailable: invited && !queue.pending,
  };
}

export type Snapshot = Awaited<ReturnType<typeof readPopupState>>;

/** Fence a pending action against the destination and original draft reviewed.
 * @param fresh - Queue reread inside the lock.
 * @param snapshot - Selection displayed before the gesture.
 */
export function requireSameSelection(
  fresh: Snapshot,
  snapshot: Snapshot | undefined,
) {
  if (
    fresh.generation !== snapshot?.generation ||
    fresh.queueGeneration !== snapshot.queueGeneration ||
    fresh.pending?.id !== snapshot.pending?.id ||
    fresh.pending?.filing !== snapshot.pending?.filing ||
    fresh.pending?.beginHash !== snapshot.pending?.beginHash ||
    fresh.pending?.folderTitle !== snapshot.pending?.folderTitle ||
    (isCaptureTagFiling(fresh.pending?.filing) &&
      (!fresh.pending.tagTitles?.length ||
        JSON.stringify(fresh.pending.tagTitles) !==
          JSON.stringify(snapshot.pending?.tagTitles))) ||
    fresh.link?.nonce !== snapshot.link?.nonce ||
    JSON.stringify(fresh.link?.identity) !==
      JSON.stringify(snapshot.link?.identity) ||
    fresh.link?.marker !== snapshot.link?.marker ||
    fresh.link?.tabId !== snapshot.link?.tabId ||
    fresh.link?.documentId !== snapshot.link?.documentId ||
    fresh.link?.origin !== snapshot.link?.origin
  )
    throw Error(changed);
}

/** Require a reader for an action specific to that linked destination.
 * @param snapshot - Selection read inside the lock.
 * @returns Live link selected for the folder request.
 */
export function requireReader(snapshot: Snapshot) {
  if (!snapshot.link) throw Error(changed);
  return snapshot.link;
}
