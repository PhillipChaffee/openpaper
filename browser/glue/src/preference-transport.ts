import {
  AnnotationStatusError,
  articleTransport,
  type ArticleSession,
} from "./article-transport";
import { confirmedScope } from "./confirmed";
import { csrfFor } from "./session";

type PreferenceRoute =
  | "/v2/favorites/changes"
  | "/v2/favorites/set"
  | "/v2/reading-position/get"
  | "/v2/reading-position/set"
  | "/v2/article-annotations/changes"
  | "/v2/article-annotations/set";

type Enrollment = (after?: number) => Promise<unknown>;
type ReplicaSelection = Pick<ArticleSession, "binding" | "identity">;
type SelectReplica = (session: ArticleSession) => ReplicaSelection;

type Protocol = {
  timedOut: string;
  checkCapabilityFrames?: boolean;
  select?: SelectReplica;
  prove?: (binding: string) => void;
  supports: (binding: string, bytes: Uint8Array) => boolean;
  request: (binding: string, selection: string) => Uint8Array;
  verify: (binding: string, selection: string, reply: Uint8Array) => string;
  prepareRejection?: (
    binding: string,
    selection: string,
    error: unknown,
  ) => () => string;
};

export type PreferenceExchange = (
  path: PreferenceRoute,
  selection: string,
  after?: number,
) => Promise<string>;

/** Pin the independently selected identity, replica and caller's liveness fence.
 * @param session - Live authenticated replica selected by the controller.
 * @returns Snapshot with a guard that rejects changes to its identity or scope.
 */
export function pinPreferenceSession(session: ArticleSession): ArticleSession {
  return pinSelectedSession(session);
}

/** Pin the feature's selected identity and replica through every live check.
 * @param session - Caller-owned view and live liveness fence.
 * @param select - Optional strict feature boundary for both the original and current selection.
 * @returns Pinned replica and identity with a guard for the original caller's view.
 */
function pinSelectedSession(
  session: ArticleSession,
  select?: SelectReplica,
): ArticleSession {
  const chosen = select ? select(session) : session;
  const binding = structuredClone(chosen.binding);
  const identity = structuredClone(chosen.identity);
  const scope = JSON.stringify(confirmedScope(binding));
  const original = JSON.stringify(identity);
  const { check, signal } = session;
  signal?.throwIfAborted();
  const grant = csrfFor(identity);
  return {
    binding,
    identity,
    ...(signal ? { signal } : {}),
    check: () => {
      signal?.throwIfAborted();
      check();
      const current = liveSelection(session, select);
      if (
        scope !== JSON.stringify(confirmedScope(current.binding)) ||
        original !== JSON.stringify(current.identity) ||
        signal !== session.signal ||
        check !== session.check
      )
        throw Error("Library selection changed.");
      signal?.throwIfAborted();
      if (csrfFor(identity) !== grant) throw Error("Session changed.");
    },
  };
}

/** Detect corruption or replacement of a previously validated live selection.
 * @param session - Original caller-owned session.
 * @param select - Optional feature-specific strict selector.
 * @returns Current selection for comparison against the pinned replica and identity.
 */
function liveSelection(session: ArticleSession, select?: SelectReplica) {
  if (!select) return session;
  try {
    return select(session);
  } catch {
    throw Error("Library selection changed.");
  }
}

/** Negotiate and exchange owner-private preferences with the live enrolled replica.
 * @param session - Identity and grant chosen by the controller before any network work.
 * @param checkEnrollment - Durable enrollment fence, optionally checking a feed cursor.
 * @param protocol - Feature's Rust capability proof and wire request and reply verifier.
 * @returns Fixed-route exchange and live guard, or undefined for an older service.
 */
export async function preferenceTransport(
  session: ArticleSession,
  checkEnrollment: Enrollment | undefined,
  protocol: Protocol,
) {
  const selected = pinSelectedSession(session, protocol.select);
  const binding = JSON.stringify(selected.binding);
  protocol.prove?.(binding);
  selected.check();
  await checkEnrollment?.();
  const { guard, send, recheck, capabilities } = await articleTransport(
    selected,
    protocol.timedOut,
  );
  const verifyEnrollment = async (after?: number) => {
    guard();
    await checkEnrollment?.(after);
    guard();
  };
  await verifyEnrollment();
  const bytes = await capabilities(
    protocol.checkCapabilityFrames ? verifyEnrollment : undefined,
  );
  await verifyEnrollment();
  const enabled = bytes !== undefined && protocol.supports(binding, bytes);
  await recheck();
  await verifyEnrollment();
  if (!enabled) return undefined;
  const exchange: PreferenceExchange = async (path, selection, after) => {
    guard();
    const body = protocol.request(binding, selection);
    await verifyEnrollment();
    await recheck();
    await verifyEnrollment(after);
    // A browser login has no reseed acknowledgement. Omitting Openpaper-Replica
    // lets the server reject recovered direct writes whose fence is unknown.
    const annotation = path.startsWith("/v2/article-annotations/");
    const checkFrame = annotation ? () => verifyEnrollment(after) : undefined;
    const verify = await send(path, body, checkFrame).then(
      (reply) => () => protocol.verify(binding, selection, reply),
      async (error: unknown) => {
        if (error instanceof AnnotationStatusError) {
          await verifyEnrollment(after);
          await recheck();
          await verifyEnrollment(after);
          throw error;
        }
        if (!protocol.prepareRejection) throw error;
        return protocol.prepareRejection(binding, selection, error);
      },
    );
    await verifyEnrollment(annotation ? after : undefined);
    const verified = verify();
    await recheck();
    await verifyEnrollment(annotation ? after : undefined);
    return verified;
  };
  return { guard, exchange };
}
