import { type Binding } from "./confirmed";
import {
  applyResourcePage,
  prepareResourcePoll,
  readResources,
} from "./resources";
import {
  csrfFor,
  currentSession,
  SessionRejected,
  type SessionIdentity,
} from "./session";

const maxPageBytes = 1_048_576;
const maxPages = 64;
const unauthorized = 401;
const networkTimeout = 15_000;

/**
 * Bound one network step, including response consumption, independently of
 * the time spent processing earlier verified pages.
 * @param parent - Optional cancellation owned by the current selected view.
 * @param operation - Network work that shares a single abort signal.
 * @returns Completed operation before cancellation or its deadline.
 */
async function networkStep<T>(
  parent: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = controller.signal;
  let rejectStopped: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject;
  });
  const abort = () => {
    rejectStopped(signal.reason as unknown);
  };
  const forward = () => {
    controller.abort(parent?.reason as unknown);
  };
  signal.addEventListener("abort", abort, { once: true });
  parent?.addEventListener("abort", forward, { once: true });
  const timer = setTimeout(() => {
    controller.abort(Error("Article download timed out."));
  }, networkTimeout);
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => operation(signal)),
      stopped,
    ]);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", forward);
    signal.removeEventListener("abort", abort);
  }
}

/**
 * Read a response incrementally so even a missing or incorrect Content-Length
 * cannot allocate an unbounded frame before the Wasm verifier sees it.
 * @param response - Successful resource-feed reply.
 * @param signal - Shared step deadline that also stops body consumption.
 * @returns The entire bounded frame, without JSON reserialization.
 */
async function frameBytes(response: Response, signal: AbortSignal) {
  signal.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) throw Error("Missing article feed response.");
  const frame = new Uint8Array(maxPageBytes);
  let length = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return frame.slice(0, length);
      if (chunk.value.length > frame.length - length) {
        cancel();
        throw Error("Article feed response exceeds the supported size.");
      }
      frame.set(chunk.value, length);
      length += chunk.value.length;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

/**
 * Check that the cookie and browser grant still belong to the selected replica.
 * @param selected - Binding selected independently of the HTTP reply.
 * @param identity - Service identity verified at application mount.
 * @param signal - Shared deadline for the session GET and its JSON body.
 * @returns The anti-CSRF token for the live device.
 */
async function verifySession(
  selected: Binding,
  identity: SessionIdentity,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const live = await currentSession(signal);
  signal.throwIfAborted();
  if (live === undefined) throw Error("Could not verify the server session.");
  if (
    !live ||
    live.device !== identity.device ||
    live.epoch !== identity.epoch ||
    live.device !== selected.device ||
    live.epoch !== selected.epoch ||
    live.server !== selected.remote.server ||
    live.account !== selected.remote.account ||
    live.library !== selected.remote.library
  )
    throw new SessionRejected(
      "Sign in again to download articles for this library.",
    );
  const csrf = csrfFor(live);
  if (!csrf)
    throw Error("Sign in again to download articles for this library.");
  return csrf;
}

/**
 * Retrieve a complete bounded frame before any page can be committed.
 * @param body - Original poll bytes prepared from the verified checkpoint.
 * @param csrf - Anti-CSRF grant bound to the current device.
 * @param step - Deadline and liveness checks for this page.
 * @param step.signal - Abort signal covering fetch and streaming response.
 * @param step.guard - Current selected view and CSRF fence.
 * @returns Original frame bytes suitable for Wasm verification.
 */
async function loadFrame(
  body: Uint8Array,
  csrf: string,
  step: { signal: AbortSignal; guard: () => void },
) {
  step.signal.throwIfAborted();
  step.guard();
  const response = await fetch("/v2/changes", {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: new Uint8Array(body),
    signal: step.signal,
  });
  step.signal.throwIfAborted();
  step.guard();
  if (response.status === unauthorized)
    throw new SessionRejected("The server rejected this session.");
  if (!response.ok)
    throw Error(`Article feed unavailable (${String(response.status)}).`);
  return frameBytes(response, step.signal);
}

/**
 * Download confirmed plaintext pages using the browser cookie and exact saved
 * cursor. A stopped download retains each independently verified checkpoint.
 * @param db - Authoritative local reader store.
 * @param request - Selected device and liveness fence owned by the visible controls.
 * @param request.binding - Independently selected local replica.
 * @param request.identity - Identity resolved through the online session endpoint.
 * @param request.check - Throws after the view or session has been superseded.
 * @param request.signal - Optional cancellation of this entire download action.
 * @returns True once the verified snapshot boundary has been reached.
 */
export async function downloadArticles(
  db: IDBDatabase,
  request: {
    binding: Binding;
    identity: SessionIdentity;
    check: () => void;
    signal?: AbortSignal;
  },
) {
  const { binding, identity, check, signal } = request;
  signal?.throwIfAborted();
  check();
  const csrf = await networkStep(signal, (step) =>
    verifySession(binding, identity, step),
  );
  const guard = () => {
    signal?.throwIfAborted();
    check();
    signal?.throwIfAborted();
    if (csrfFor(identity) !== csrf) throw Error("Session changed.");
  };
  for (let page = 0; page < maxPages; page++) {
    guard();
    const poll = await prepareResourcePoll(db, binding);
    guard();
    const frame = await networkStep(signal, (step) =>
      loadFrame(poll.body, csrf, { signal: step, guard }),
    );
    guard();
    await applyResourcePage(db, { ...poll, frame }, guard);
    guard();
    const checkpoint = await readResources(db, binding);
    guard();
    if (checkpoint.position === checkpoint.highWater) return true;
  }
  return false;
}
