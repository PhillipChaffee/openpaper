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

type Protocol = {
  timedOut: string;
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
  const binding = structuredClone(session.binding);
  const identity = structuredClone(session.identity);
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
      if (
        scope !== JSON.stringify(confirmedScope(session.binding)) ||
        original !== JSON.stringify(session.identity) ||
        signal !== session.signal ||
        check !== session.check
      )
        throw Error("Library selection changed.");
      signal?.throwIfAborted();
      if (csrfFor(identity) !== grant) throw Error("Session changed.");
    },
  };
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
  const selected = pinPreferenceSession(session);
  const binding = JSON.stringify(selected.binding);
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
  const bytes = await capabilities();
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
