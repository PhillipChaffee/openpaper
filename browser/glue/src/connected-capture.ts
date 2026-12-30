import { commitRows, readCheckpoint } from "./storage";
import type { SessionIdentity } from "./session";
import { CapturePlan } from "../../../target/browser-store/openpaper_browser";
import { liveDelivery, type ConnectedCaptureView } from "./connected-delivery";
export {
  receiveLinkedCapture,
  type ConnectedCaptureView,
} from "./connected-delivery";
import {
  destination,
  requestBody,
  inspect,
  freeze,
  receiptItem,
  type ConnectedArticle,
  type FrozenCapture,
} from "./connected-capture-wire";
export type {
  ConnectedArticle,
  ConnectedPendingCapture,
} from "./connected-capture-wire";

export type LinkedCaptureView = ConnectedCaptureView & { linkedOrigin: string };
type SavedReceipt = { begin: Uint8Array; receipt: Uint8Array };
const pendingChanged = "The selected pending save has changed.";
type CaptureAction = {
  id: string;
  deliver: (body: string) => Promise<Uint8Array>;
};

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
  const { generation, values } = await readCheckpoint(db, key, [
    "pending",
    "saved",
  ]);
  guard();
  const pending = values[0] as FrozenCapture | null | undefined;
  const saved = values[1] as SavedReceipt | undefined;
  return { generation, pending, saved, key, guard };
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
  const plan = new CapturePlan(
    pending.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    return inspect(plan, pending, kind(view));
  } finally {
    plan.free();
  }
}

/** Persist exactly one validated snapshot before it can be sent to the service.
 * @param db - Authoritative reader store.
 * @param view - Current view and its independently selected identity.
 * @param article - Plaintext form values to freeze.
 * @returns The durable pending article and capture ID.
 */
export async function stageConnectedCapture(
  db: IDBDatabase,
  view: ConnectedCaptureView | LinkedCaptureView,
  article: ConnectedArticle,
) {
  const { generation, pending, key, guard } = await checkpoint(db, view);
  if (pending) throw Error("Retry or discard the existing pending save first.");
  const frozen = freeze(view.identity, article, kind(view));
  const plan = new CapturePlan(
    frozen.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    const selected = inspect(plan, frozen, kind(view));
    requestBody(view.identity, frozen);
    await commitRows(db, key, {
      expected: generation,
      rows: [["pending", frozen]],
      guard,
    });
    guard();
    return selected;
  } finally {
    plan.free();
  }
}

/** Recover a committed acknowledgement for a concurrent delivery of the selected ID.
 * @param identity - Independently selected destination.
 * @param saved - Last acknowledged frozen Begin and exact receipt.
 * @param id - Capture ID requested by the current view.
 * @returns Verified item ID if this receipt is for the selected capture.
 */
function savedItem(
  identity: SessionIdentity,
  saved: SavedReceipt | undefined,
  id: string,
) {
  if (!saved) return undefined;
  const plan = new CapturePlan(
    saved.begin,
    JSON.stringify(destination(identity)),
  );
  try {
    return plan.capture() === id ? receiptItem(plan, saved.receipt) : undefined;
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
 * @param action.deliver - Sends immutable request bytes to that linked reader.
 * @returns Verified item identifier after durable acknowledgement.
 */
export async function sendLinkedCapture(
  db: IDBDatabase,
  view: LinkedCaptureView,
  action: CaptureAction,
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
 * @param action.deliver - Transport of the canonical saved request.
 * @param action.guard - Transport liveness check.
 * @returns Verified item ID stored atomically with pending removal.
 */
async function sendPending(
  db: IDBDatabase,
  view: ConnectedCaptureView,
  action: CaptureAction & { guard: () => void },
) {
  const {
    generation,
    pending,
    saved,
    key,
    guard: selected,
  } = await checkpoint(db, view);
  const { id } = action;
  const prior = savedItem(view.identity, saved, id);
  const guard = () => {
    selected();
    action.guard();
  };
  guard();
  if (prior) return prior;
  if (!pending) throw Error(pendingChanged);
  const plan = new CapturePlan(
    pending.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    if (inspect(plan, pending, kind(view)).id !== id)
      throw Error(pendingChanged);
    const receipt = await action.deliver(requestBody(view.identity, pending));
    guard();
    const item = receiptItem(plan, receipt);
    guard();
    try {
      await commitRows(db, key, {
        expected: generation,
        rows: [
          ["pending", null],
          ["saved", { begin: pending.begin, receipt }],
        ],
        guard,
      });
    } catch (error) {
      const latest = await checkpoint(db, view);
      guard();
      if (savedItem(view.identity, latest.saved, id) !== item) throw error;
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
 * @param id - Pending ID whose retry the caller explicitly discards.
 */
export async function discardConnectedCapture(
  db: IDBDatabase,
  view: ConnectedCaptureView | LinkedCaptureView,
  id: string,
) {
  const { generation, pending, key, guard } = await checkpoint(db, view);
  if (!pending) throw Error(pendingChanged);
  const plan = new CapturePlan(
    pending.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    if (plan.capture() !== id) throw Error(pendingChanged);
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
