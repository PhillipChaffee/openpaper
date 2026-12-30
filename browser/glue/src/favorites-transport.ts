import {
  favorites_request,
  supports_favorites,
  verify_favorites_reply,
  verify_obsolete_favorite,
} from "../../../target/browser-store/openpaper_browser";
import { FavoriteRejection, type ArticleSession } from "./article-transport";
import type {
  FavoriteAssignment,
  FavoriteEntry,
  Page,
} from "./favorite-store-records";
import {
  preferenceTransport,
  type PreferenceExchange,
} from "./preference-transport";

export { pinPreferenceSession as pinFavoriteSession } from "./preference-transport";

/** Negotiate the owner-private preference routes for an opted-in, active replica.
 * @param session - Independently selected authenticated browser session and optional durable enrollment fence.
 * @returns Bounded, verified Favorites transport or undefined for older services.
 */
export async function favoritesTransport(
  session: ArticleSession & {
    checkEnrollment?: (after?: number) => Promise<unknown>;
  },
) {
  const transport = await preferenceTransport(
    session,
    session.checkEnrollment,
    {
      timedOut: "Favorites request timed out.",
      supports: supports_favorites,
      request: favorites_request,
      verify: verify_favorites_reply,
      prepareRejection,
    },
  );
  if (!transport) return undefined;
  transport.guard();
  return favoriteRoutes(transport.guard, transport.exchange);
}

/** Decode the already verified endpoint replies for the local reducer.
 * @param guard - Live session fence shared with storage operations.
 * @param exchange - Scoped and verified wire transfer.
 * @returns Favorite routes and the current session guard.
 */
function favoriteRoutes(guard: () => void, exchange: PreferenceExchange) {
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

/** Propagate transport failures immediately and defer verification of a bounded reply.
 * @param binding - Independently pinned replica binding.
 * @param selection - Exact JSON used to build the request.
 * @param error - Rejection from the bounded wire exchange.
 * @returns A verifier to run after confirming that enrollment is still active.
 */
function prepareRejection(binding: string, selection: string, error: unknown) {
  if (!(error instanceof FavoriteRejection)) throw error;
  return () => {
    verify_obsolete_favorite(binding, selection, error.status, error.bytes);
    return "obsolete";
  };
}
