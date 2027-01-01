import { readReceipt, receiptItem } from "./connected-capture-receipt";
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
  type CaptureFiling,
} from "./connected-capture-wire";

/** The isolated extension script waited its full deadline without any reply event. */
export class LinkedReplyTimeout extends Error {}

export type ConnectedCaptureView = {
  identity: SessionIdentity;
  check: () => void;
};
const unauthorized = 401;
const accepted = 200;
const linkedDeliveryTimeout = 15_000;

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
 * @param signal - Optional enclosing linked delivery deadline.
 * @returns Live device's locally held anti-CSRF grant.
 */
async function liveCsrf(identity: SessionIdentity, signal?: AbortSignal) {
  const live = await currentSession(signal);
  signal?.throwIfAborted();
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
 * @param signal - Optional deadline covering session lookup and the response.
 * @returns A live V1 transport for ordinary reader form submissions.
 */
export function liveDelivery(view: ConnectedCaptureView, signal?: AbortSignal) {
  return delivery(view, signal);
}

/**
 * Select the same-origin endpoint after validating any linked envelope.
 * @param view - Independently selected reader state.
 * @param signal - Cancellation covering the session lookup and complete response.
 * @param filing - Validated V2 filing from a linked request only.
 * @returns A guarded transport using only the authenticated same-origin route.
 */
async function delivery(
  view: ConnectedCaptureView,
  signal?: AbortSignal,
  filing?: CaptureFiling,
) {
  view.check();
  if ("linkedOrigin" in view)
    throw Error("Connected delivery requires the signed-in reader.");
  const identity = { ...view.identity };
  const csrf = await liveCsrf(identity, signal);
  const guard = () => {
    signal?.throwIfAborted();
    view.check();
    if (!sameIdentity(identity, view.identity) || csrfFor(identity) !== csrf)
      throw Error("Session changed.");
  };
  guard();
  return {
    guard,
    deliver: async (body: string) => {
      guard();
      const route = filing !== undefined ? "/v2/captures" : "/v1/captures";
      const response = await fetch(route, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrf,
          ...(filing !== undefined
            ? { "Openpaper-Version": "1", "Openpaper-Schema": "1" }
            : {}),
        },
        ...(signal ? { signal } : {}),
        body,
      });
      guard();
      if (response.status === unauthorized)
        throw new SessionRejected("The server rejected this session.");
      if (response.status !== accepted)
        throw Error("Article save failed (" + String(response.status) + ").");
      const receipt = await readReceipt(response, signal);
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
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = Error("Linked article save timed out.");
      controller.abort(error);
      reject(error);
    }, linkedDeliveryTimeout);
  });
  try {
    return await Promise.race([
      submitLinked(view, body, controller.signal),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Keep the capture verifier alive for a single deadline-bounded service operation.
 * @param view - Selected reader document and destination.
 * @param body - Original canonical linked request.
 * @param signal - Deadline covering every asynchronous service step.
 * @returns Verified receipt before the deadline.
 */
async function submitLinked(
  view: ConnectedCaptureView,
  body: string,
  signal: AbortSignal,
) {
  view.check();
  const frozen = parseLinkedRequest(view.identity, body);
  const plan = new CapturePlan(
    frozen.begin,
    JSON.stringify(destination(view.identity)),
  );
  try {
    inspect(plan, frozen, "BrowserSnapshot");
    const transport = await delivery(view, signal, frozen.filing);
    transport.guard();
    const receipt = await transport.deliver(body);
    receiptItem(plan, receipt, frozen.filing);
    transport.guard();
    return receipt;
  } finally {
    plan.free();
  }
}
