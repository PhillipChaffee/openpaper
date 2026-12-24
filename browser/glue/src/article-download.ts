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

/**
 * Read a response incrementally so even a missing or incorrect Content-Length
 * cannot allocate an unbounded frame before the Wasm verifier sees it.
 * @param response - Successful resource-feed reply.
 * @returns The entire bounded frame, without JSON reserialization.
 */
async function frameBytes(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw Error("Missing article feed response.");
  const frame = new Uint8Array(maxPageBytes);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return frame.slice(0, length);
      if (chunk.value.length > frame.length - length) {
        await reader.cancel();
        throw Error("Article feed response exceeds the supported size.");
      }
      frame.set(chunk.value, length);
      length += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Check that the cookie and browser grant still belong to the selected replica.
 * @param selected - Binding selected independently of the HTTP reply.
 * @param identity - Service identity verified at application mount.
 * @returns The anti-CSRF token for the live device.
 */
async function verifySession(selected: Binding, identity: SessionIdentity) {
  const live = await currentSession();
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
 * Download confirmed plaintext pages using the browser cookie and exact saved
 * cursor. A stopped download retains each independently verified checkpoint.
 * @param db - Authoritative local reader store.
 * @param request - Selected device and liveness fence owned by the visible controls.
 * @param request.binding - Independently selected local replica.
 * @param request.identity - Identity resolved through the online session endpoint.
 * @param request.check - Throws after the view or session has been superseded.
 * @returns True once the verified snapshot boundary has been reached.
 */
export async function downloadArticles(
  db: IDBDatabase,
  request: { binding: Binding; identity: SessionIdentity; check: () => void },
) {
  const { binding, identity, check } = request;
  const csrf = await verifySession(binding, identity);
  const guard = () => {
    check();
    if (csrfFor(identity) !== csrf) throw Error("Session changed.");
  };
  for (let page = 0; page < maxPages; page++) {
    guard();
    const poll = await prepareResourcePoll(db, binding);
    guard();
    const response = await fetch("/v2/changes", {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: new Uint8Array(poll.body),
    });
    guard();
    if (response.status === unauthorized)
      throw new SessionRejected("The server rejected this session.");
    if (!response.ok)
      throw Error(`Article feed unavailable (${String(response.status)}).`);
    const frame = await frameBytes(response);
    guard();
    await applyResourcePage(db, { ...poll, frame }, guard);
    guard();
    const checkpoint = await readResources(db, binding);
    if (checkpoint.position === checkpoint.highWater) return true;
  }
  return false;
}
