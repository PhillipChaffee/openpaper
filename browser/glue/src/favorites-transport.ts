import {
  favorites_request,
  supports_favorites,
  verify_favorites_reply,
  verify_obsolete_favorite,
} from "../../../target/browser-store/openpaper_browser";
import {
  articleTransport,
  FavoriteRejection,
  type ArticleSession,
} from "./article-transport";
import { confirmedScope } from "./confirmed";
import {
  type FavoriteAssignment,
  type FavoriteEntry,
  type Page,
} from "./favorite-store-records";
import { csrfFor } from "./session";

type FavoriteExchange = (
  path: "/v2/favorites/changes" | "/v2/favorites/set",
  selection: string,
  after?: number,
) => Promise<string>;

/** Pin the independently selected identity, replica and caller's liveness fence.
 * @param session - Live authenticated replica selected by the controller.
 * @returns Snapshot with a guard that rejects changes to its identity or scope.
 */
export function pinFavoriteSession(session: ArticleSession): ArticleSession {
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

/** Negotiate the owner-private preference routes for an opted-in, active replica.
 * @param session - Independently selected authenticated browser session and optional durable enrollment fence.
 * @returns Bounded, verified Favorites transport or undefined for older services.
 */
export async function favoritesTransport(
  session: ArticleSession & {
    checkEnrollment?: (after?: number) => Promise<unknown>;
  },
) {
  const selected = pinFavoriteSession(session);
  const { checkEnrollment } = session;
  const binding = JSON.stringify(selected.binding);
  selected.check();
  await checkEnrollment?.();
  const { guard, send, recheck, capabilities } = await articleTransport(
    selected,
    "Favorites request timed out.",
  );
  const verifyEnrollment = async (after?: number) => {
    guard();
    await checkEnrollment?.(after);
    guard();
  };
  await verifyEnrollment();
  const bytes = await capabilities();
  await verifyEnrollment();
  const enabled = bytes !== undefined && supports_favorites(binding, bytes);
  await recheck();
  await verifyEnrollment();
  if (!enabled) return undefined;
  const exchange: FavoriteExchange = async (path, selection, after) => {
    guard();
    const body = favorites_request(binding, selection);
    await verifyEnrollment();
    await recheck();
    await verifyEnrollment(after);
    // A browser login has no reseed acknowledgement. Omitting Openpaper-Replica
    // lets the server reject recovered direct writes whose fence is unknown.
    const reply = await send(path, body).catch((error: unknown) => {
      if (error instanceof FavoriteRejection) return error;
      throw error;
    });
    await verifyEnrollment();
    const verified = checkedReply(binding, selection, reply);
    await recheck();
    await verifyEnrollment();
    return verified;
  };
  return favoriteRoutes(guard, exchange);
}

/** Decode the already verified endpoint replies for the local reducer.
 * @param guard - Live session fence shared with storage operations.
 * @param exchange - Scoped and verified wire transfer.
 * @returns Favorite routes and the current session guard.
 */
function favoriteRoutes(guard: () => void, exchange: FavoriteExchange) {
  return {
    guard,
    changes: async (after: number) => {
      const verified = await exchange(
        "/v2/favorites/changes",
        JSON.stringify({ after }),
        after,
      );
      guard();
      return JSON.parse(verified) as Page;
    },
    set: async (assignment: FavoriteAssignment) => {
      const verified = await exchange(
        "/v2/favorites/set",
        JSON.stringify(assignment),
      );
      guard();
      if (verified === "obsolete") return "obsolete" as const;
      return (JSON.parse(verified) as { entry: FavoriteEntry }).entry;
    },
  };
}

/** Verify both kinds of reply against the original request before rechecking the session.
 * @param binding - Independently pinned replica binding.
 * @param selection - Exact JSON used to build the request.
 * @param reply - Bounded response bytes with the original rejection status when applicable.
 * @returns Verified JSON or a terminal rejection of the selected generation.
 */
function checkedReply(
  binding: string,
  selection: string,
  reply: Uint8Array | FavoriteRejection,
) {
  if (reply instanceof FavoriteRejection) {
    verify_obsolete_favorite(binding, selection, reply.status, reply.bytes);
    return "obsolete";
  }
  return verify_favorites_reply(binding, selection, reply);
}
