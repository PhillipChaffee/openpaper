import { commitRows, readCheckpoint } from "./storage";
import {
  csrfFor,
  currentSession,
  SessionRejected,
  type SessionIdentity,
} from "./session";
import { CapturePlan } from "../../../target/browser-store/openpaper_browser";
import {
  destination,
  requestBody,
  inspect,
  freeze,
  readReceipt,
  receiptItem,
  type ConnectedArticle,
  type FrozenCapture,
} from "./connected-capture-wire";
export type {
  ConnectedArticle,
  ConnectedPendingCapture,
} from "./connected-capture-wire";

export type ConnectedCaptureView = {
  identity: SessionIdentity;
  check: () => void;
};
type SavedReceipt = { begin: Uint8Array; receipt: Uint8Array };
const unauthorized = 401;
const accepted = 200;
const pendingChanged = "The selected pending save has changed.";

/** Isolate pending plaintext from other epochs and intake queues.
 * @param identity - Independently selected signed-in destination.
 * @returns Ordered database scope excluding transient login-device grants.
 */
function scope(identity: SessionIdentity) {
  const { server, account, library, epoch } = identity;
  return ["connected-plaintext", server, account, library, epoch];
}

/** Read the pending row and last receipt from the same destination checkpoint.
 * @param db - Authoritative reader store.
 * @param view - Current view and its independently selected identity.
 * @returns Consistent revision, frozen pending row and last durable receipt.
 */
async function checkpoint(db: IDBDatabase, view: ConnectedCaptureView) {
  view.check();
  const { generation, values } = await readCheckpoint(
    db,
    scope(view.identity),
    ["pending", "saved"],
  );
  view.check();
  const pending = values[0] as FrozenCapture | null | undefined;
  const saved = values[1] as SavedReceipt | undefined;
  return { generation, pending, saved };
}

/** Recover the current draft after a reader reload without sending it.
 * @param db - Authoritative reader store.
 * @param view - Current view and its independently selected identity.
 * @returns The validated pending article, if one exists for this account epoch.
 */
export async function readPendingCapture(
  db: IDBDatabase,
  view: ConnectedCaptureView,
) {
  const { pending } = await checkpoint(db, view);
  if (!pending) return undefined;
  const plan = new CapturePlan(
    pending.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    return inspect(plan, pending);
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
  view: ConnectedCaptureView,
  article: ConnectedArticle,
) {
  const { generation, pending } = await checkpoint(db, view);
  if (pending) throw Error("Retry or discard the existing pending save first.");
  const frozen = freeze(view.identity, article);
  const plan = new CapturePlan(
    frozen.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    const selected = inspect(plan, frozen);
    requestBody(view.identity, frozen);
    await commitRows(db, scope(view.identity), {
      expected: generation,
      rows: [["pending", frozen]],
      guard: view.check,
    });
    view.check();
    return selected;
  } finally {
    plan.free();
  }
}

/** Verify the cookie against every field of the independently selected identity.
 * @param identity - Current connected reader selection.
 * @returns The live device's locally held CSRF grant.
 */
async function liveCsrf(identity: SessionIdentity) {
  const live = await currentSession();
  if (live === undefined) throw Error("Could not verify the server session.");
  if (
    !live ||
    live.server !== identity.server ||
    live.account !== identity.account ||
    live.library !== identity.library ||
    live.epoch !== identity.epoch ||
    live.device !== identity.device
  )
    throw new SessionRejected(
      "Sign in again to save articles to this library.",
    );
  const csrf = csrfFor(live);
  if (typeof csrf !== "string" || !csrf)
    throw Error("Sign in again to save articles to this library.");
  return csrf;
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
  view.check();
  const csrf = await liveCsrf(view.identity);
  const guard = () => {
    view.check();
    if (csrfFor(view.identity) !== csrf) throw Error("Session changed.");
  };
  const { generation, pending, saved } = await checkpoint(db, view);
  const prior = savedItem(view.identity, saved, id);
  guard();
  if (prior) return prior;
  if (!pending) throw Error(pendingChanged);
  const plan = new CapturePlan(
    pending.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    if (inspect(plan, pending).id !== id) throw Error(pendingChanged);
    const response = await fetch("/v1/captures", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: requestBody(view.identity, pending),
    });
    guard();
    if (response.status === unauthorized)
      throw new SessionRejected("The server rejected this session.");
    if (response.status !== accepted)
      throw Error("Article save failed (" + String(response.status) + ").");
    const receipt = await readReceipt(response);
    const item = receiptItem(plan, receipt);
    guard();
    try {
      await commitRows(db, scope(view.identity), {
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
  view: ConnectedCaptureView,
  id: string,
) {
  const { generation, pending } = await checkpoint(db, view);
  if (!pending) throw Error(pendingChanged);
  const plan = new CapturePlan(
    pending.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    if (plan.capture() !== id) throw Error(pendingChanged);
    await commitRows(db, scope(view.identity), {
      expected: generation,
      rows: [["pending", null]],
      guard: view.check,
    });
    view.check();
  } finally {
    plan.free();
  }
}
