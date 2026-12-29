import { CapturePlan } from "../../../target/browser-store/openpaper_browser";
import {
  csrfFor,
  currentSession,
  SessionRejected,
  type SessionIdentity,
} from "./session";
import {
  destination,
  inspect,
  parseLinkedRequest,
  readReceipt,
  receiptItem,
} from "./connected-capture-wire";

export type ConnectedCaptureView = {
  identity: SessionIdentity;
  check: () => void;
};
const unauthorized = 401;
const accepted = 200;

/**
 * Compare every field of an independently selected session.
 * @param left - Current or live session identity.
 * @param right - Identity selected before beginning delivery.
 * @returns Whether the same account, device, library and epoch remain selected.
 */
function sameIdentity(left: SessionIdentity, right: SessionIdentity) {
  return (
    left.server === right.server &&
    left.account === right.account &&
    left.library === right.library &&
    left.epoch === right.epoch &&
    left.device === right.device
  );
}

/**
 * Read the CSRF grant only for the independently selected cookie identity.
 * @param identity - Current connected reader selection.
 * @returns Live device's locally held anti-CSRF grant.
 */
async function liveCsrf(identity: SessionIdentity) {
  const live = await currentSession();
  if (live === undefined) throw Error("Could not verify the server session.");
  if (!live || !sameIdentity(live, identity))
    throw new SessionRejected(
      "Sign in again to save articles to this library.",
    );
  const csrf = csrfFor(live);
  if (typeof csrf !== "string" || !csrf)
    throw Error("Sign in again to save articles to this library.");
  return csrf;
}

/**
 * Bind one same-origin delivery operation to the live cookie and selected view.
 * @param view - Independently selected reader state.
 * @returns A guarded transport using only the authenticated same-origin route.
 */
export async function liveDelivery(view: ConnectedCaptureView) {
  view.check();
  if ("linkedOrigin" in view)
    throw Error("Connected delivery requires the signed-in reader.");
  const identity = { ...view.identity };
  const csrf = await liveCsrf(identity);
  const guard = () => {
    view.check();
    if (!sameIdentity(identity, view.identity) || csrfFor(identity) !== csrf)
      throw Error("Session changed.");
  };
  guard();
  return {
    guard,
    deliver: async (body: string) => {
      guard();
      const response = await fetch("/v1/captures", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body,
      });
      guard();
      if (response.status === unauthorized)
        throw new SessionRejected("The server rejected this session.");
      if (response.status !== accepted)
        throw Error("Article save failed (" + String(response.status) + ").");
      const receipt = await readReceipt(response);
      guard();
      return receipt;
    },
  };
}

/**
 * Verify a linked snapshot and submit only its exact canonical service request.
 * The caller owns the opt-in link and must bind this view to the sending document.
 * @param view - Independently selected current signed-in reader.
 * @param body - Untrusted transport request payload.
 * @returns Exact acknowledgement bytes independently verified against the snapshot.
 */
export async function receiveLinkedCapture(
  view: ConnectedCaptureView,
  body: string,
) {
  view.check();
  const frozen = parseLinkedRequest(view.identity, body);
  const plan = new CapturePlan(
    frozen.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    inspect(plan, frozen, "BrowserSnapshot");
    const transport = await liveDelivery(view);
    transport.guard();
    const receipt = await transport.deliver(body);
    receiptItem(plan, receipt);
    transport.guard();
    return receipt;
  } finally {
    plan.free();
  }
}
