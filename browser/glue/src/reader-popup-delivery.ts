import { CaptureConsentError } from "./capture-consent";
import {
  discardConnectedCapture,
  sendLinkedCapture,
  stageConnectedCapture,
  type ConnectedPendingCapture,
  type LinkedCaptureView,
} from "./connected-capture";
import { isCaptureFolderId } from "./connected-capture-filing";
import { deliverToReader, type ReaderLink } from "./extension-reader-link";
import type { PageSnapshot } from "./extension-page";
import type { FolderChoice } from "./reader-popup-folders";
/** Select a single delivery destination with a liveness fence owned by this popup.
 * @param panel - Extension popup root.
 * @param link - Confirmed origin and reader invitation.
 * @returns Extension-local outbox address.
 */
export function readerView(
  panel: HTMLElement,
  link: ReaderLink,
): LinkedCaptureView {
  return {
    identity: link.identity,
    linkedOrigin: link.origin,
    check: () => {
      if (!panel.isConnected) throw Error("The popup closed.");
    },
  };
}

/** Remove only the displayed draft with its original filing.
 * @param db - Extension profile database.
 * @param selected - Confirmed reader destination.
 * @param pending - Draft revalidated inside the popup lock.
 * @returns Status after the removal commits.
 */
async function removePending(
  db: IDBDatabase,
  selected: LinkedCaptureView,
  pending: ConnectedPendingCapture | undefined,
) {
  if (!pending) throw Error("The pending article changed.");
  if (isCaptureFolderId(pending.filing)) {
    if (!pending.beginHash)
      throw Error("Missing folder save confirmation data.");
    await discardConnectedCapture(
      db,
      selected,
      pending.id,
      pending.filing,
      pending.beginHash,
    );
  } else if (pending.filing)
    await discardConnectedCapture(db, selected, pending.id, pending.filing);
  else await discardConnectedCapture(db, selected, pending.id);
  return "Pending copy removed.";
}

/** Deliver a new capture or retry just the ID shown in the popup.
 * @param db - Extension profile database.
 * @param snapshot - Selection rechecked inside the popup lock.
 * @param operation - Action context for collecting and delivering page text.
 * @param operation.panel - Controls belonging to this popup instance.
 * @param operation.collect - Toolbar-authorized top-level page reader.
 * @param operation.action - Explicitly chosen action.
 * @param operation.folder - Folder freshly verified against its displayed title and page.
 * @returns Outcome to display after the queue has been reread.
 */
export async function publish(
  db: IDBDatabase,
  snapshot: {
    link: ReaderLink | undefined;
    pending: ConnectedPendingCapture | undefined;
  },
  operation: {
    panel: HTMLElement;
    collect: (tab: number) => Promise<PageSnapshot>;
    action: string;
    folder?: FolderChoice;
  },
) {
  const { link, pending } = snapshot;
  if (!link) throw Error("The pending article changed.");
  const selected = readerView(operation.panel, link);
  if (operation.action === "remove")
    return removePending(db, selected, pending);
  selected.check();
  let draft = pending;
  if (!draft) {
    const { text, url, title } = await operation.collect(link.tabId);
    const article = {
      title: title || new URL(url).hostname,
      text,
      url,
    };
    draft = operation.folder
      ? await stageConnectedCapture(
          db,
          selected,
          article,
          operation.folder.id,
          operation.folder.title,
        )
      : operation.action === "archive"
        ? await stageConnectedCapture(db, selected, article, "archive")
        : await stageConnectedCapture(db, selected, article);
  }
  try {
    await sendLinkedCapture(db, selected, {
      id: draft.id,
      ...(draft.beginHash ? { beginHash: draft.beginHash } : {}),
      ...(draft.filing ? { filing: draft.filing } : {}),
      deliver: (body) => deliverToReader(link, body),
    });
    if (isCaptureFolderId(draft.filing))
      return pending ? "Original folder save confirmed." : "Saved to folder.";
    if (pending?.filing) return "Original Archive save confirmed.";
    return draft.filing ? "Saved to Archive." : "Saved to your reader.";
  } catch (error) {
    if (error instanceof CaptureConsentError) throw error;
    if (isCaptureFolderId(draft.filing))
      return "Folder save pending. Keep the same reader open or link it again, then retry.";
    if (draft.filing)
      return "Archive save pending. Keep the same reader open or link it again, then retry. An older reader may need an update.";
    return "Save not confirmed. Check the reader tab and link it again if needed, then retry.";
  }
}
