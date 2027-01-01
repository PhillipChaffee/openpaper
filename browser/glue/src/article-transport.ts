import { serviceError } from "./service-error";
import { type Binding } from "./confirmed";
import { networkStep } from "./network-step";
import {
  csrfFor,
  currentSession,
  SessionRejected,
  type SessionIdentity,
} from "./session";

const maxPageBytes = 1_048_576;
const maxOutcomeBytes = 4096;
const maxCapabilityBytes = 32_768;
const maxAnnotationBytes = 262_144;
export const maxFolderLookupBytes = 32_768;
const success = 200;
const unauthorized = 401;
const forbidden = 403;
const notFound = 404;
const conflict = 409;
const contentTooLarge = 413;
const favoriteSet = "/v2/favorites/set";

export class FavoriteRejection extends Error {
  readonly status: number;
  readonly bytes: Uint8Array;

  constructor(status: number, bytes: Uint8Array) {
    super("Favorite assignment rejected.");
    this.status = status;
    this.bytes = bytes;
  }
}

/** A recoverable annotation conflict or limit rejection, without a response body. */
export class AnnotationStatusError extends Error {
  readonly status: typeof conflict | typeof contentTooLarge;

  constructor(status: typeof conflict | typeof contentTooLarge) {
    super(`Article annotation service unavailable (${String(status)}).`);
    this.status = status;
  }
}

export type ArticleSession = {
  binding: Binding;
  identity: SessionIdentity;
  check: () => void;
  signal?: AbortSignal;
};
const responseLimits = {
  "/v1/mutations": maxOutcomeBytes,
  "/v2/mutations": maxOutcomeBytes,
  "/v2/changes": maxPageBytes,
  "/v2/folders/name": maxOutcomeBytes,
  "/v2/folders/names": maxFolderLookupBytes,
  "/v2/favorites/changes": 32_768,
  [favoriteSet]: maxOutcomeBytes,
  "/v2/reading-position/get": maxOutcomeBytes,
  "/v2/reading-position/set": maxOutcomeBytes,
  "/v2/article-annotations/changes": maxAnnotationBytes,
  "/v2/article-annotations/set": maxAnnotationBytes,
};
type Endpoint = keyof typeof responseLimits;
type FrameCheck = () => Promise<void>;

export type LibraryView = {
  identity: SessionIdentity;
  binding: Binding;
  active: () => boolean;
  refresh: () => Promise<void>;
  download: () => Promise<boolean>;
  recheck: () => Promise<void>;
};

/** Check the selected account before each storage or network step.
 * @param view - Selected library and current grant fence.
 * @returns A guard for the transport and local queue.
 */
export function guardFor(view: LibraryView) {
  return () => {
    if (!view.active()) throw Error("Library selection changed.");
  };
}

/**
 * Read a response incrementally so even a missing or incorrect Content-Length
 * cannot allocate an unbounded frame before the Wasm verifier sees it.
 * @param response - Successful service reply.
 * @param limit - Maximum length of this endpoint’s response.
 * @param fence - Shared step deadline and optional durable enrollment check.
 * @param fence.signal - Shared deadline that stops body consumption.
 * @param fence.checkFrame - Durable enrollment or cursor check before and after consuming each chunk.
 * @returns The entire bounded frame, without JSON reserialization.
 */
async function frameBytes(
  response: Response,
  limit: number,
  fence: {
    signal: AbortSignal;
    checkFrame?: (() => Promise<void>) | undefined;
  },
) {
  const { signal, checkFrame } = fence;
  signal.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) throw Error("Missing article response.");
  const frame = new Uint8Array(limit);
  let length = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (checkFrame) await checkFrame();
    signal.throwIfAborted();
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (checkFrame) await checkFrame();
      signal.throwIfAborted();
      if (chunk.done) return frame.slice(0, length);
      if (chunk.value.length > frame.length - length) {
        throw Error("Article response exceeds the supported size.");
      }
      frame.set(chunk.value, length);
      length += chunk.value.length;
    }
  } catch (error) {
    cancel();
    throw error;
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
    live.server !== identity.server ||
    live.account !== identity.account ||
    live.library !== identity.library ||
    live.device !== identity.device ||
    live.epoch !== identity.epoch ||
    live.device !== selected.device ||
    live.epoch !== selected.epoch ||
    live.server !== selected.remote.server ||
    live.account !== selected.remote.account ||
    live.library !== selected.remote.library
  )
    throw new SessionRejected("Sign in again to access this library.");
  const csrf = csrfFor(live);
  if (!csrf) throw Error("Sign in again to access this library.");
  return csrf;
}

/**
 * Retrieve a complete bounded frame before any page can be committed.
 * @param body - Original verified poll or mutation bytes.
 * @param csrf - Anti-CSRF grant bound to the current device.
 * @param step - Deadline and liveness checks for this page.
 * @param step.path - Fixed resource or mutation route.
 * @param step.signal - Abort signal covering fetch and streaming response.
 * @param step.guard - Current selected view and CSRF fence.
 * @param step.checkFrame - Optional durable enrollment check during streaming.
 * @returns Original frame bytes suitable for Wasm verification.
 */
async function loadFrame(
  body: Uint8Array,
  csrf: string,
  step: {
    path: Endpoint;
    signal: AbortSignal;
    guard: () => void;
    checkFrame?: (() => Promise<void>) | undefined;
  },
) {
  step.signal.throwIfAborted();
  step.guard();
  const response = await fetch(step.path, {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: new Uint8Array(body),
    signal: step.signal,
  });
  const annotation = step.path.startsWith("/v2/article-annotations/");
  const position = step.path.startsWith("/v2/reading-position/");
  const rejection =
    step.path === favoriteSet &&
    (response.status === notFound || response.status === conflict) &&
    response.headers.get("Content-Type") === "application/json";
  try {
    step.signal.throwIfAborted();
    step.guard();
    if (
      response.status === unauthorized ||
      ((position || annotation) && response.status === forbidden)
    )
      throw new SessionRejected("The server rejected this session.");
    if (
      annotation &&
      (response.status === conflict || response.status === contentTooLarge)
    )
      throw new AnnotationStatusError(response.status);
    if (response.status !== success && !rejection)
      throw serviceError(
        response.status,
        `Article service unavailable (${String(response.status)}).`,
      );
  } catch (error) {
    if (position || annotation || step.path.startsWith("/v2/favorites/"))
      void response.body?.cancel().catch(() => {});
    throw error;
  }
  if (rejection) {
    const bytes = await frameBytes(response, maxOutcomeBytes, step);
    throw new FavoriteRejection(response.status, bytes);
  }
  return frameBytes(response, responseLimits[step.path], step);
}

/**
 * Read a bounded capability document under the same session fences as article requests.
 * @param signal - Deadline covering the response and its streamed body.
 * @param guard - Original account selection and grant check.
 * @param checkFrame - Optional durable enrollment fence while reading the capability document.
 * @returns Original document bytes, or no document on legacy services.
 */
async function loadCapabilities(
  signal: AbortSignal,
  guard: () => void,
  checkFrame?: FrameCheck,
) {
  signal.throwIfAborted();
  guard();
  const response = await fetch("/v1/capabilities", {
    method: "GET",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  try {
    signal.throwIfAborted();
    guard();
    if (response.status === unauthorized)
      throw new SessionRejected("The server rejected this session.");
    if (response.status === notFound) {
      void response.body?.cancel().catch(() => {});
      return undefined;
    }
    if (response.status !== success)
      throw serviceError(
        response.status,
        `Capabilities unavailable (${String(response.status)}).`,
      );
  } catch (error) {
    void response.body?.cancel().catch(() => {});
    throw error;
  }
  return frameBytes(response, maxCapabilityBytes, { signal, checkFrame });
}

/** Bind the current view to the grant verified by the session endpoint.
 * @param identity - Pinned active session identity.
 * @param csrf - Grant issued for that session.
 * @param fence - Captured controls for the live selection.
 * @param fence.signal - Optional view cancellation signal.
 * @param fence.check - Current view and replica selection check.
 * @returns Guard that rejects cancellation, selection changes and replacement grants.
 */
function sessionGuard(
  identity: SessionIdentity,
  csrf: string,
  fence: { signal: AbortSignal | undefined; check: () => void },
) {
  const { signal, check } = fence;
  return () => {
    signal?.throwIfAborted();
    check();
    signal?.throwIfAborted();
    if (csrfFor(identity) !== csrf) throw Error("Session changed.");
  };
}

/**
 * Recheck the cookie and bind all subsequent I/O to the same live device.
 * @param request - Independently selected browser, session and liveness checks.
 * @param timedOut - Message if a network step exceeds its deadline.
 * @returns Bounded same-origin sender and a fence for local transactions.
 */
export async function articleTransport(
  request: ArticleSession,
  timedOut: string,
) {
  const { binding, identity, check, signal } = request;
  signal?.throwIfAborted();
  check();
  const verify = () =>
    networkStep(
      signal,
      (step) => verifySession(binding, identity, step),
      timedOut,
    );
  const csrf = await verify();
  const guard = sessionGuard(identity, csrf, { signal, check });
  guard();
  const send = async (path: Endpoint, body: Uint8Array, frame?: FrameCheck) => {
    try {
      return await networkStep(
        signal,
        (step) =>
          loadFrame(body, csrf, {
            path,
            signal: step,
            guard,
            checkFrame: frame,
          }),
        timedOut,
      );
    } catch (error) {
      if (path === "/v2/folders/names" && error instanceof SessionRejected) {
        // Remounting after an endpoint-only rejection would repeat this lookup.
        guard();
        const live = await verify().catch(() => undefined);
        guard();
        if (live === csrf)
          throw Error("Folder names are unavailable.", { cause: error });
      }
      throw error;
    }
  };
  const recheck = async () => {
    guard();
    const live = await verify();
    guard();
    if (live !== csrf) throw Error("Session changed.");
  };
  const capabilities = async (checkFrame?: FrameCheck) => {
    guard();
    const bytes = await networkStep(
      signal,
      (step) => loadCapabilities(step, guard, checkFrame),
      timedOut,
    );
    guard();
    return bytes;
  };
  return { guard, send, recheck, capabilities };
}
