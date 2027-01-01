import { commitRows, readCheckpoint } from "./storage";
import { isCaptureFolderId } from "./connected-capture-filing";
import {
  captureRow,
  readCaptureRow,
  selectedTarget,
} from "./connected-capture-rows";
import { CapturePlan } from "../../../target/browser-store/openpaper_browser";
import {
  LinkedReplyTimeout,
  liveDelivery,
  type ConnectedCaptureView,
} from "./connected-delivery";
export {
  receiveLinkedCapture,
  type ConnectedCaptureView,
} from "./connected-delivery";
import {
  boundedReceipt,
  captureManifest,
  destination,
  requestBody,
  inspect,
  freeze,
  receiptItem,
  type CaptureFiling,
  type ConnectedArticle,
  type ConnectedPendingCapture,
} from "./connected-capture-wire";
export type {
  ConnectedArticle,
  ConnectedPendingCapture,
} from "./connected-capture-wire";

export type LinkedCaptureView = ConnectedCaptureView & { linkedOrigin: string };
type FolderId = `folder:${string}`;
type FolderSelection = [
  article: ConnectedArticle,
  filing: FolderId,
  folderTitle: string,
];
type FolderDraft = ConnectedPendingCapture & {
  filing: FolderId;
  folderTitle: string;
  beginHash: string;
};
type StageSelection<View> = View extends LinkedCaptureView
  ? [article: ConnectedArticle, filing?: "archive"] | FolderSelection
  : [article: ConnectedArticle, filing?: never];
type DiscardSelection<View, Filing> = [
  id: string,
  filing?: View extends LinkedCaptureView ? Filing : never,
  ...proof: [Filing] extends [FolderId]
    ? [beginHash: string]
    : [beginHash?: string],
];
type ExpectedCapture = Pick<
  ConnectedPendingCapture,
  "id" | "filing" | "beginHash"
>;
const pendingChanged = "The selected pending save has changed.";
type CaptureAction<Filing extends CaptureFiling = CaptureFiling> = {
  id: string;
  filing?: Filing;
  deliver: (body: string) => Promise<Uint8Array>;
} & ([Filing] extends [FolderId]
  ? { beginHash: string }
  : { beginHash?: string });

/** A folder always requires proof of the exact Begin originally displayed.
 * @param plan - Verifier for the independently selected row.
 * @param filing - Durable selection on the row.
 * @param beginHash - Digest from the selected draft, or an in-flight verifier.
 * @throws When the selected folder lacks a digest or the original Begin changed.
 */
function requireSelectedBegin(
  plan: CapturePlan,
  filing: CaptureFiling | undefined,
  beginHash: string | undefined,
) {
  if (beginHash === undefined && !isCaptureFolderId(filing)) return;
  if (plan.hash() !== beginHash) throw Error(pendingChanged);
}

/**
 * Detect the queue selected by the caller, including through structural typing.
 * @param view - Reader or linked extension selection.
 * @returns Whether the view names an independent linked-reader origin.
 */
function isLinked(view: ConnectedCaptureView): view is LinkedCaptureView {
  return "linkedOrigin" in view;
}

/**
 * Choose the only acquisition kind accepted by the selected queue.
 * @param view - Independent current selection.
 * @returns Fixed capture acquisition kind.
 */
function kind(view: ConnectedCaptureView) {
  return isLinked(view) ? "BrowserSnapshot" : "PlainText";
}

/** Isolate pending plaintext from other epochs and intake queues.
 * @param view - Independently selected destination and optional linked origin.
 * @returns Ordered database scope excluding transient login-device grants.
 */
function scope(view: ConnectedCaptureView) {
  const { server, account, library, epoch } = view.identity;
  if (isLinked(view)) {
    const origin = new URL(view.linkedOrigin);
    if (
      !["http:", "https:"].includes(origin.protocol) ||
      origin.origin !== view.linkedOrigin
    )
      throw Error("Invalid linked reader origin.");
    return [
      "linked-connected-plaintext",
      view.linkedOrigin,
      server,
      account,
      library,
      epoch,
    ];
  }
  return ["connected-plaintext", server, account, library, epoch];
}

/** Read the pending row and last receipt from the same destination checkpoint.
 * @param db - Authoritative reader store.
 * @param view - Current view and its independently selected identity.
 * @returns Consistent revision, frozen pending row and last durable receipt.
 */
async function checkpoint(db: IDBDatabase, view: ConnectedCaptureView) {
  view.check();
  const key = scope(view);
  const device = view.identity.device;
  const guard = () => {
    view.check();
    if (
      JSON.stringify(scope(view)) !== JSON.stringify(key) ||
      view.identity.device !== device
    )
      throw Error(pendingChanged);
  };
  const { generation, values } = await readCheckpoint(
    db,
    key,
    ["pending", "saved"],
    undefined,
    true,
  );
  guard();
  const pending =
    values[0] === null
      ? undefined
      : readCaptureRow(values[0], "bytes", isLinked(view));
  const saved = readCaptureRow(values[1], "receipt", isLinked(view));
  return { generation, pending, saved, key, guard };
}

/** Bind each original Begin to the independently selected destination.
 * @param view - Live selection owning the queue.
 * @param begin - Original bytes for a pending or acknowledged capture.
 * @returns A verifier owned by the caller.
 */
function selectedPlan(view: ConnectedCaptureView, begin: Uint8Array) {
  return new CapturePlan(begin, JSON.stringify(destination(view.identity)));
}

/** Recover the current draft after a reader reload without sending it.
 * @param db - Authoritative reader store.
 * @param view - Current view and its independently selected identity.
 * @returns The validated pending article, if one exists for this account epoch.
 */
export async function readPendingCapture(
  db: IDBDatabase,
  view: ConnectedCaptureView | LinkedCaptureView,
) {
  const { pending } = await checkpoint(db, view);
  if (!pending) return undefined;
  const plan = selectedPlan(view, pending.begin);
  try {
    return inspect(plan, pending, kind(view));
  } finally {
    plan.free();
  }
}

/** Stage a linked folder snapshot and return its exact Begin digest for retry and removal.
 * @param db - Authoritative capture store.
 * @param view - Selected reader invitation and account.
 * @param selection - Article, canonical folder ID and original display title.
 * @returns The durable folder draft including its digest.
 */
export function stageConnectedCapture(
  db: IDBDatabase,
  view: LinkedCaptureView,
  ...selection: FolderSelection
): Promise<FolderDraft>;
export function stageConnectedCapture<View extends ConnectedCaptureView>(
  db: IDBDatabase,
  view: View,
  ...selection: StageSelection<View>
): Promise<ConnectedPendingCapture>;
/** Persist exactly one validated snapshot before it can be sent to the service.
 * @param db - Authoritative reader store.
 * @param view - Current view and its independently selected identity.
 * @param selection - Article and optional linked filing. A folder ID requires its original display title.
 * @returns The durable pending article and capture ID.
 */
export async function stageConnectedCapture<View extends ConnectedCaptureView>(
  db: IDBDatabase,
  view: View,
  ...selection: StageSelection<View>
) {
  const [article, filing, folderTitle] = selection;
  const { generation, pending, key, guard } = await checkpoint(db, view);
  const target = selectedTarget(isLinked(view), filing, folderTitle);
  if (pending) throw Error("Retry or discard the existing pending save first.");
  const frozen = { ...freeze(view.identity, article, kind(view)), ...target };
  const plan = selectedPlan(view, frozen.begin);
  try {
    const selected = inspect(plan, frozen, kind(view));
    requestBody(view.identity, frozen);
    await commitRows(db, key, {
      expected: generation,
      rows: [["pending", captureRow(frozen)]],
      guard,
    });
    guard();
    return selected;
  } finally {
    plan.free();
  }
}

/** Recover a committed acknowledgement for a concurrent delivery of the selected ID.
 * @param view - Independently selected queue and destination.
 * @param queue - Consistent pending and saved records from this destination.
 * @param selection - Chosen ID, filing and Begin digest for folders and in-flight recovery.
 * @returns Verified item ID if this receipt is for the selected capture.
 */
function savedItem(
  view: ConnectedCaptureView,
  queue: Awaited<ReturnType<typeof checkpoint>>,
  selection: ExpectedCapture,
) {
  const { pending, saved } = queue;
  if (!saved) return undefined;
  const plan = selectedPlan(view, saved.begin);
  try {
    if (plan.capture() !== selection.id) return undefined;
    if (
      saved.filing !== selection.filing ||
      captureManifest(saved.begin).kind !== kind(view) ||
      (pending && captureManifest(pending.begin).capture === selection.id)
    )
      throw Error(pendingChanged);
    requireSelectedBegin(plan, saved.filing, selection.beginHash);
    return receiptItem(plan, saved.receipt, saved.filing);
  } finally {
    plan.free();
  }
}

/** Send or retry the selected durable snapshot with the browser's live session.
 * @param db - Authoritative reader store.
 * @param view - Current view and its independently selected identity.
 * @param id - Exact pending capture ID explicitly selected for delivery.
 * @returns Item ID from the verified server receipt committed with queue removal.
 */
export async function sendConnectedCapture(
  db: IDBDatabase,
  view: ConnectedCaptureView,
  id: string,
) {
  const transport = await liveDelivery(view);
  return sendPending(db, view, { id, ...transport });
}

/**
 * Deliver a linked snapshot only through the already-authorized reader transport.
 * @param db - Extension-owned authoritative store.
 * @param view - Selected linked reader and independently named account epoch.
 * @param action - Exact pending capture and document-bound delivery callback.
 * @param action.id - Selected pending capture identifier.
 * @param action.filing - Must match the durable Archive or folder selection, absent for ordinary saves.
 * @param action.beginHash - Required digest from a selected folder draft.
 * @param action.deliver - Sends immutable request bytes to that linked reader.
 * @returns Verified item identifier after durable acknowledgement.
 */
export async function sendLinkedCapture<Filing extends CaptureFiling>(
  db: IDBDatabase,
  view: LinkedCaptureView,
  action: CaptureAction<Filing>,
): Promise<string> {
  if (!isLinked(view)) throw Error("Expected linked capture view.");
  return sendPending(db, view, { ...action, guard: view.check });
}

/**
 * Replay a frozen capture through the selected transport and commit its receipt once.
 * @param db - Authoritative capture store.
 * @param view - Independently selected capture queue.
 * @param action - Delivery capability and caller-owned liveness fence.
 * @param action.id - Pending identifier explicitly chosen for delivery.
 * @param action.filing - Expected filing of the selected snapshot.
 * @param action.beginHash - Required digest from a selected folder draft.
 * @param action.deliver - Transport of the canonical saved request.
 * @param action.guard - Transport liveness check.
 * @returns Verified item ID stored atomically with pending removal.
 */
async function sendPending(
  db: IDBDatabase,
  view: ConnectedCaptureView,
  action: CaptureAction & { guard: () => void },
) {
  const queue = await checkpoint(db, view);
  const { generation, pending, key, guard: selected } = queue;
  const prior = savedItem(view, queue, action);
  const guard = () => {
    selected();
    action.guard();
  };
  guard();
  if (prior) return prior;
  if (!pending || pending.filing !== action.filing) throw Error(pendingChanged);
  const plan = selectedPlan(view, pending.begin);
  try {
    requireSelectedBegin(plan, pending.filing, action.beginHash);
    if (inspect(plan, pending, kind(view)).id !== action.id)
      throw Error(pendingChanged);
    const recover = async () => {
      guard();
      const latest = await checkpoint(db, view);
      guard();
      return savedItem(view, latest, { ...action, beginHash: plan.hash() });
    };
    const body = requestBody(view.identity, pending);
    let reply: Uint8Array;
    try {
      reply = await action.deliver(body);
    } catch (error) {
      if (!isLinked(view) || !(error instanceof LinkedReplyTimeout))
        throw error;
      const verified = await recover().catch(() => undefined);
      guard();
      if (verified) return verified;
      throw error;
    }
    const receipt = new Uint8Array(boundedReceipt(reply));
    guard();
    const item = receiptItem(plan, receipt, pending.filing);
    guard();
    try {
      await commitRows(db, key, {
        expected: generation,
        rows: [
          ["pending", null],
          ["saved", captureRow(pending, receipt)],
        ],
        guard,
      });
    } catch (error) {
      if ((await recover()) !== item) throw error;
    }
    guard();
    return item;
  } finally {
    plan.free();
  }
}

/** Abandon retry of exactly the selected capture using its read generation.
 * @param db - Authoritative reader store.
 * @param view - Current view and its independently selected identity.
 * @param selection - Pending ID, matching filing and original Begin digest for folder drafts.
 */
export async function discardConnectedCapture<
  View extends ConnectedCaptureView,
  Filing extends CaptureFiling,
>(db: IDBDatabase, view: View, ...selection: DiscardSelection<View, Filing>) {
  const [id, filing, beginHash] = selection;
  const { generation, pending, key, guard } = await checkpoint(db, view);
  if (!pending || pending.filing !== filing) throw Error(pendingChanged);
  const plan = selectedPlan(view, pending.begin);
  try {
    requireSelectedBegin(plan, pending.filing, beginHash);
    if (plan.capture() !== id) throw Error(pendingChanged);
    if (isLinked(view)) inspect(plan, pending, kind(view));
    await commitRows(db, key, {
      expected: generation,
      rows: [["pending", null]],
      guard,
    });
    guard();
  } finally {
    plan.free();
  }
}
