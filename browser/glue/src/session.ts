import { networkStep } from "./network-step";
import { serviceError } from "./service-error";
import { commitRows, readCheckpoint } from "./storage";
import { valid_replica } from "./account-actions";

export type SessionIdentity = {
  server: string;
  account: string;
  library: string;
  device: string;
  epoch: string;
};
type Grant = { csrf: string; device: string };
const unauthorized = 401;
const unconfigured = 404;
const registered = 200;
const forbidden = 403;
const conflict = 409;
export const cacheKey = "openpaper.saved-session";
export const sessionKey = "openpaper.web-session";

/** Indicates the server explicitly rejected or replaced the selected session. */
export class SessionRejected extends Error {}

/** Registration did not create an account because the name already belongs to one. */
export class UsernameTaken extends Error {}

/** The server has disabled new registrations. */
export class RegistrationClosed extends Error {}

/**
 * Contact the same-origin Openpaper session endpoint. Refuse redirects carrying form data.
 * @param path - Fixed API route.
 * @param options - Same-origin method, body and CSRF metadata.
 * @returns Uncached HTTP response.
 */
function call(path: string, options: RequestInit = {}) {
  return fetch("/v1/" + path, {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    ...options,
  });
}

/**
 * Resolve the active identity exclusively from its HttpOnly cookie.
 * @param signal - Optional cancellation shared with the enclosing service operation.
 * @returns Authenticated session, signed-out state, or absent service.
 */
export async function currentSession(signal?: AbortSignal) {
  const response = await call("session", signal ? { signal } : undefined);
  if (!response.ok) void response.body?.cancel().catch(() => {});
  if (response.status === unauthorized) return null;
  if (response.status === unconfigured) return undefined;
  if (!response.ok)
    throw serviceError(response.status, "Could not verify the server session.");
  const value: unknown = await response.json().catch((error: unknown) => {
    signal?.throwIfAborted();
    if (error instanceof SyntaxError)
      throw Error("Could not verify the server session.");
    throw error;
  });
  return verifiedIdentity(value);
}

/** Keep only the five public identity fields checked by the Rust replica decoder.
 * @param value - Service session response or reader invitation.
 * @returns The service, library, account, device and epoch identifiers.
 */
export function verifiedIdentity(value: unknown): SessionIdentity {
  if (!value || typeof value !== "object")
    throw Error("Invalid session identity.");
  const { server, account, library, device, epoch } = value as SessionIdentity;
  const identity = { server, account, library, device, epoch };
  if (
    typeof device !== "string" ||
    typeof library !== "string" ||
    !valid_replica(library, JSON.stringify(makeBinding(library, identity)))
  )
    throw Error("Invalid session identity.");
  return identity;
}

/**
 * Construct a typed local binding for a server-issued login device.
 * @param local - Independently named local replica.
 * @param identity - Authenticated service identity.
 * @returns Binding for local authoring.
 */
function makeBinding(local: string, identity: SessionIdentity) {
  return {
    local,
    remote: {
      server: identity.server,
      account: identity.account,
      library: identity.library,
    },
    device: identity.device,
    epoch: identity.epoch,
    incarnation: identity.device.replace(/^device:/u, "incarnation:"),
    last_sequence: 0,
  };
}

/**
 * Reopen this login device's replica, preserving every other device and its outbox.
 * @param db - Browser database.
 * @param identity - Verified server identity.
 * @returns Active replica key.
 */
export async function sessionReplica(
  db: IDBDatabase,
  identity: SessionIdentity,
) {
  const local = identity.device.replace(/^device:/u, "library:");
  const binding = makeBinding(local, identity);
  const scope = ["library", local];
  const read = () => readCheckpoint(db, scope, ["binding"]);
  let checkpoint = await read();
  if (!checkpoint.generation) {
    try {
      await commitRows(db, scope, {
        expected: 0,
        rows: [["binding", JSON.stringify(binding)]],
      });
      return local;
    } catch (error) {
      checkpoint = await read();
      if (!checkpoint.generation) throw error;
    }
  }
  const saved = checkpoint.values[0];
  if (typeof saved !== "string" || !valid_replica(local, saved))
    throw Error("Local replica identity conflict.");
  const value = JSON.parse(saved) as typeof binding;
  if (
    value.remote.server !== identity.server ||
    value.remote.account !== identity.account ||
    value.remote.library !== identity.library ||
    value.epoch !== identity.epoch ||
    value.device !== identity.device ||
    value.incarnation !== binding.incarnation
  )
    throw Error("Local replica identity conflict.");
  return local;
}

/**
 * Exchange supplied credentials for the browser-managed HttpOnly session.
 * @param username - User-entered account name.
 * @param password - User-entered password.
 */
export async function signIn(username: string, password: string) {
  const response = await call("login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!response.ok) throw Error("Sign-in failed.");
  localStorage.setItem(cacheKey, "null");
  localStorage.setItem(sessionKey, "null");
  const grant = (await response.json()) as Grant;
  if (
    typeof grant.csrf !== "string" ||
    !grant.csrf ||
    typeof grant.device !== "string"
  )
    throw Error("Invalid login response.");
  localStorage.setItem(
    sessionKey,
    JSON.stringify({ csrf: grant.csrf, device: grant.device }),
  );
}

/** Create an account without opening a session or retaining the recovery factor.
 * @param username - Exact account name entered by the user.
 * @param password - Exact password supplied to the registration endpoint.
 * @param signal - Cancellation owned by the visible registration attempt.
 * @returns One-time recovery code for immediate display only.
 */
export async function registerAccount(
  username: string,
  password: string,
  signal: AbortSignal,
) {
  const response = await call("register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
    signal,
  });
  if (response.status === conflict) throw new UsernameTaken();
  if (response.status === forbidden) throw new RegistrationClosed();
  if (response.status !== registered)
    throw Error("Registration was not confirmed.");
  const result = (await response.json()) as { recovery_code?: unknown } | null;
  const code = result?.recovery_code;
  if (
    typeof code !== "string" ||
    !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(code)
  )
    throw Error("Invalid registration response.");
  return code;
}

/** Check the original grant synchronously, including before a peer storage event.
 * @param grant - Session storage value pinned before resolving the account.
 * @returns Whether this browser still has the same readable session.
 */
export function sameGrant(grant: string | null) {
  try {
    return grant === localStorage.getItem(sessionKey);
  } catch {
    return false;
  }
}

/**
 * Read the anti-CSRF token only when it belongs to the current cookie device.
 * @param identity - Verified cookie session.
 * @returns The device's anti-CSRF token when locally available.
 */
export function csrfFor(identity: SessionIdentity) {
  return grantToken(identity, localStorage.getItem(sessionKey));
}

/** Select the token from a single snapshot of the browser grant.
 * @param identity - Verified cookie session.
 * @param raw - Grant pinned to the request.
 * @returns The token for this device, when available.
 */
function grantToken(identity: SessionIdentity, raw: string | null) {
  let grant: Grant | null;
  try {
    grant = JSON.parse(raw ?? "null") as Grant | null;
  } catch {
    throw Error("Invalid browser session grant.");
  }
  return grant?.device === identity.device ? grant.csrf : undefined;
}

/**
 * Revoke the verified login device with its server-issued anti-CSRF token.
 * @param identity - Currently verified session identity.
 * @param grant - Browser grant pinned before the request.
 */
async function revoke(identity: SessionIdentity, grant: string | null) {
  const csrf = grantToken(identity, grant);
  if (!csrf) throw Error("Sign in again to end this session.");
  const response = await call("logout", {
    method: "POST",
    headers: { "X-CSRF-Token": csrf },
  });
  if (!response.ok && response.status !== unauthorized)
    throw Error("Sign-out failed.");
}

/**
 * Check whether this profile has previously used the service.
 * @returns Whether a session grant or explicit logout has been recorded.
 */
export function knownService() {
  return (
    localStorage.getItem(cacheKey) !== null ||
    localStorage.getItem(sessionKey) !== null
  );
}

const sessionStorageUnavailable =
  "Browser session storage is unavailable. Reconnect and retry after restoring storage access.";

/** Translate denied storage access into a local session status.
 * @param access - A synchronous browser storage operation.
 * @returns The result of a successful read or update.
 */
function sessionStorageAccess<T>(access: () => T) {
  try {
    return access();
  } catch {
    throw Error(sessionStorageUnavailable);
  }
}

/** Check the stored identity and current device grant before offline use.
 * @returns The identity eligible to reopen this browser's saved library.
 */
function savedIdentity() {
  const raw = sessionStorageAccess(() => localStorage.getItem(cacheKey));
  if (!raw || raw === "null") return null;
  let cached;
  try {
    cached = verifiedIdentity(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
  return sessionStorageAccess(() => csrfFor(cached)) ? cached : null;
}

/** Read the cookie before considering a previously verified offline identity.
 * @param trusted - Whether the previous identity transition was durably recorded.
 * @returns The resolved identity and whether the browser is disconnected.
 */
async function readReaderIdentity(trusted: boolean) {
  try {
    const identity = await networkStep(
      undefined,
      currentSession,
      "Session verification timed out. Sign in again or reload to retry.",
    );
    return { identity, offline: false };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    if (!trusted) throw Error(sessionStorageUnavailable, { cause: error });
    return { offline: true, identity: savedIdentity() };
  }
}

/** Store the verified identity while protecting a newer grant on cleanup.
 * @param identity - Verified reader or signed-out state.
 * @param grant - Browser grant pinned before verification.
 */
function saveCache(identity: SessionIdentity | null, grant: string | null) {
  sessionStorageAccess(() => {
    const value = JSON.stringify(identity);
    const previous = localStorage.getItem(cacheKey);
    if (previous === value) return;
    try {
      localStorage.setItem(cacheKey, value);
    } catch (error) {
      // Remove only this grant's stale cache if a peer has not replaced it.
      if (
        grant !== null &&
        localStorage.getItem(sessionKey) === grant &&
        localStorage.getItem(cacheKey) === previous
      )
        localStorage.removeItem(cacheKey);
      throw error;
    }
  });
}

/** Resolve each reader mount against the current cookie, grant and durable identity.
 * @returns A resolver and logout action sharing offline trust for this mount.
 */
export function readerSession() {
  const initial = { verified: null, pinned: false };
  let trust: { verified: string | null; pinned: boolean } | undefined = initial;
  const trusted = (grant: string | null) =>
    !!trust && (!trust.pinned || trust.verified === grant);
  const grantValue = () =>
    sessionStorageAccess(() => localStorage.getItem(sessionKey));
  const signOut = async (identity: SessionIdentity) => {
    const grant = grantValue();
    const before = trust;
    await revoke(identity, grant);
    const peer = trust;
    trust = undefined;
    const current = grantValue();
    if (current !== grant) {
      // Only the replacement verified while this request was pending may reopen.
      if (peer !== before && current && peer?.verified === current)
        trust = { verified: current, pinned: true };
      return;
    }
    try {
      saveCache(null, grant);
    } finally {
      if (grantValue() === grant)
        sessionStorageAccess(() => {
          localStorage.setItem(sessionKey, "null");
        });
    }
    trust = initial;
  };
  const resolve = async (current: () => boolean, invalidate: boolean) => {
    if (invalidate) trust = undefined;
    const grant = grantValue();
    if (invalidate) {
      saveCache(null, grant);
      trust = initial;
    }
    const { identity, offline } = await readReaderIdentity(trusted(grant));
    if (!current()) return undefined;
    const definitive = !offline && identity !== undefined;
    if (definitive) trust = undefined;
    if (grant !== grantValue())
      throw Error("Your session changed. Reload to verify it.");
    if (definitive) saveCache(identity, grant);
    const matches =
      !!identity && !!sessionStorageAccess(() => grantToken(identity, grant));
    if (definitive) trust = { verified: matches ? grant : null, pinned: false };
    if (!trusted(grant)) throw Error(sessionStorageUnavailable);
    return {
      grant,
      identity,
      offline,
      canRevoke: matches,
      standalone:
        !identity &&
        (identity === undefined || offline) &&
        !sessionStorageAccess(knownService),
    };
  };
  return { resolve, signOut };
}
