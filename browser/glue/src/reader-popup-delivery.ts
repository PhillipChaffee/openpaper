import { api } from "./client";
import { CaptureConsentError, requireCaptureConsent } from "./capture-consent";
import {
  discardConnectedCapture,
  sendLinkedCapture,
  stageConnectedCapture,
  type ConnectedPendingCapture,
  type LinkedCaptureView,
} from "./connected-capture";
import {
  isCaptureTagFiling,
  type captureTagSelection,
} from "./connected-capture-tags";
import { isCaptureFolderId } from "./connected-capture-filing";
import { deliverToReader, type ReaderLink } from "./extension-reader-link";
import type { PageSnapshot } from "./extension-page";
import type { FolderChoice } from "./reader-popup-folders";
type FilingAction =
  | "archive"
  | "send"
  | "remove"
  | FolderChoice
  | ReturnType<typeof captureTagSelection>;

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
  if (isCaptureFolderId(pending.filing) || isCaptureTagFiling(pending.filing)) {
    if (!pending.beginHash) throw Error("Missing save confirmation data.");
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
 * @param snapshot.link - Revalidated reader invitation.
 * @param snapshot.queueGeneration - Storage revision reviewed before this operation.
 * @param snapshot.pending - Frozen article selected for retry or removal.
 * @param operation - Action context for collecting and delivering page text.
 * @param operation.panel - Controls belonging to this popup instance.
 * @param operation.collect - Toolbar-authorized top-level page reader.
 * @param operation.action - Explicit click or freshly verified folder or tag selection.
 * @returns Outcome to display after the queue has been reread.
 */
export async function publish(
  db: IDBDatabase,
  snapshot: {
    link: ReaderLink | undefined;
    pending: ConnectedPendingCapture | undefined;
    queueGeneration: number;
  },
  operation: {
    panel: HTMLElement;
    collect: (tab: number) => Promise<PageSnapshot>;
    action: FilingAction;
  },
) {
  const { link, pending } = snapshot;
  if (!link) throw Error("The pending article changed.");
  const selected = {
    ...readerView(operation.panel, link),
    expectedQueueGeneration: snapshot.queueGeneration,
  };
  if (operation.action === "remove")
    return removePending(db, selected, pending);
  selected.check();
  let draft = pending;
  if (!draft) {
    const { text, url, title } = await operation.collect(link.tabId);
    await requireCaptureConsent(api, "reader");
    const article = {
      title: title || new URL(url).hostname,
      text,
      url,
    };
    const { action } = operation;
    draft =
      typeof action === "object" && "filing" in action
        ? await stageConnectedCapture(
            db,
            selected,
            article,
            action.filing,
            action.tagTitles,
          )
        : typeof action === "object"
          ? await stageConnectedCapture(
              db,
              selected,
              article,
              action.id,
              action.title,
            )
          : operation.action === "archive"
            ? await stageConnectedCapture(db, selected, article, "archive")
            : await stageConnectedCapture(db, selected, article);
  }
  if (!pending) selected.expectedQueueGeneration++;
  return deliverDraft(db, selected, { link, draft, retry: !!pending });
}

/** Verify a receipt for the original filing before announcing success.
 * @param db - Extension database containing the staged article.
 * @param selected - Live queue address.
 * @param delivery - Frozen article and its intended recipient.
 * @param delivery.link - Confirmed invitation used for delivery.
 * @param delivery.draft - Draft whose filing and digest must be preserved.
 * @param delivery.retry - Whether the user retried a previous save.
 * @returns Result to announce after refreshing the outbox.
 */
async function deliverDraft(
  db: IDBDatabase,
  selected: LinkedCaptureView,
  delivery: {
    link: ReaderLink;
    draft: ConnectedPendingCapture;
    retry: boolean;
  },
) {
  const { link, draft, retry } = delivery;
  if (
    (isCaptureFolderId(draft.filing) || isCaptureTagFiling(draft.filing)) &&
    !draft.beginHash
  )
    throw Error("Missing save confirmation data.");
  try {
    await sendLinkedCapture(db, selected, {
      id: draft.id,
      ...(draft.beginHash ? { beginHash: draft.beginHash } : {}),
      ...(draft.filing ? { filing: draft.filing } : {}),
      deliver: (body) => deliverToReader(link, body),
    });
    return confirmedMessage(draft, retry);
  } catch (error) {
    if (error instanceof CaptureConsentError) throw error;
    if (isCaptureTagFiling(draft.filing))
      return "Tagged Inbox save pending. Keep the same reader open or link it again, then retry. An older reader or server may need an update.";
    if (isCaptureFolderId(draft.filing))
      return "Folder save pending. Keep the same reader open or link it again, then retry.";
    if (draft.filing)
      return "Archive save pending. Keep the same reader open or link it again, then retry. An older reader may need an update.";
    return "Save not confirmed. Check the reader tab and link it again if needed, then retry.";
  }
}

/** Describe the verified receipt without inferring current placement.
 * @param draft - Original capture and filing.
 * @param retry - Whether the user explicitly retried the original operation.
 * @returns Text for the popup status region.
 */
function confirmedMessage(draft: ConnectedPendingCapture, retry: boolean) {
  if (isCaptureFolderId(draft.filing))
    return retry ? "Original folder save confirmed." : "Saved to folder.";
  if (isCaptureTagFiling(draft.filing))
    return retry ? "Original tagged save confirmed." : "Saved with tags.";
  if (retry && draft.filing) return "Original Archive save confirmed.";
  return draft.filing ? "Saved to Archive." : "Saved to your reader.";
}
