import {
  favorites_request,
  supports_favorites,
  verify_favorites_reply,
} from "../../../target/browser-store/openpaper_browser";
import { articleTransport, type ArticleSession } from "./article-transport";
import { confirmedScope } from "./confirmed";
import { csrfFor } from "./session";

export type FavoriteEntry = {
  item: string;
  generation: number;
  revision: number;
  favorite: boolean;
};
export type FavoriteAssignment = {
  item: string;
  generation: number;
  expected_revision: number;
  favorite: boolean;
};
type FavoritePage = { after: number; entries: FavoriteEntry[]; more: boolean };

/** Pin the independently selected identity, replica and caller's liveness fence.
 * @param session - Live authenticated replica selected by the controller.
 * @returns Snapshot with a guard that rejects changes to its identity or scope.
 */
function pinned(session: ArticleSession): ArticleSession {
  const binding = structuredClone(session.binding);
  const identity = structuredClone(session.identity);
  const scope = JSON.stringify(confirmedScope(binding));
  const original = JSON.stringify(identity);
  const { check, signal } = session;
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
    },
  };
}

/** Negotiate the owner-private preference routes for an opted-in, active replica.
 * @param session - Independently selected authenticated browser session.
 * @returns Bounded, verified Favorites transport or undefined for older services.
 */
export async function favoritesTransport(session: ArticleSession) {
  const selected = pinned(session);
  const binding = JSON.stringify(selected.binding);
  selected.check();
  const initialGrant = csrfFor(selected.identity);
  const { guard, send, recheck, capabilities } = await articleTransport(
    selected,
    "Favorites request timed out.",
  );
  guard();
  if (csrfFor(selected.identity) !== initialGrant)
    throw Error("Session changed.");
  const bytes = await capabilities();
  guard();
  const enabled = bytes !== undefined && supports_favorites(binding, bytes);
  await recheck();
  guard();
  if (!enabled) return undefined;
  const exchange = async (
    path: "/v2/favorites/changes" | "/v2/favorites/set",
    selection: string,
  ) => {
    guard();
    const body = favorites_request(binding, selection);
    await recheck();
    guard();
    // A browser login has no reseed acknowledgement. Omitting Openpaper-Replica
    // lets the server reject recovered direct writes whose fence is unknown.
    const reply = await send(path, body);
    guard();
    const verified = verify_favorites_reply(binding, selection, reply);
    await recheck();
    guard();
    return verified;
  };
  return {
    guard,
    changes: async (after: number) => {
      const verified = await exchange(
        "/v2/favorites/changes",
        JSON.stringify({ after }),
      );
      guard();
      return JSON.parse(verified) as FavoritePage;
    },
    set: async (assignment: FavoriteAssignment) => {
      const verified = await exchange(
        "/v2/favorites/set",
        JSON.stringify(assignment),
      );
      guard();
      return (JSON.parse(verified) as { entry: FavoriteEntry }).entry;
    },
  };
}
