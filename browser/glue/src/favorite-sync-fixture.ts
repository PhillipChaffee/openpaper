import "fake-indexeddb/auto";
import { vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { type ArticleSession } from "./article-transport";
import { favoriteStore, type FavoriteEntry } from "./favorite-store";
import {
  assignment,
  binding,
  capability,
  identity,
  remote,
} from "./favorites-transport-fixture";
import { openStore } from "./storage";
import { type SessionIdentity } from "./session";
import { initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });

export const setRoute = "/v2/favorites/set";
export const changesRoute = "/v2/favorites/changes";
/** A live fixture has no external controller to retire it. */
export const guard = () => {};
export const first = {
  item: assignment.item,
  generation: assignment.generation,
};

/** Construct a confirmed item generation for a synthetic service account.
 * @param generation - Numeric content generation.
 * @returns Independent preference reference.
 */
export function reference(generation: number) {
  return { ...first, generation };
}

/** Make a service response with independently selected destination and epoch.
 * @param after - Requested last committed cursor.
 * @param entries - Server entries in feed order.
 * @param more - Whether the server has another full page.
 * @returns Synthetic Favorites page reply.
 */
export function wirePage(
  after: number,
  entries: FavoriteEntry[],
  more = false,
) {
  return Response.json({
    destination: remote,
    epoch: identity.epoch,
    after,
    entries,
    more,
  });
}

/** Make a service acknowledgement for a simulated authoritative choice.
 * @param entry - Current server preference for the selected generation.
 * @returns Synthetic Favorites set reply.
 */
export function wireReceipt(entry: FavoriteEntry) {
  return Response.json({ destination: remote, epoch: identity.epoch, entry });
}

/** Open a real durable preference store and a mutable caller selection.
 * @param selected - Service identity for the independently selected device.
 * @returns Database, its replica store and the caller's mutable session.
 */
export async function openFavoriteSync(
  selected: ArticleSession = {
    identity: structuredClone(identity),
    binding: structuredClone(binding),
    check: vi.fn(),
  },
) {
  const db = await openStore("favorite-sync-" + crypto.randomUUID(), guard);
  return { db, store: favoriteStore(db, selected.binding), selected };
}

/** Install bounded synthetic fetch handlers without replacing the Wasm or IndexedDB.
 * @returns Controllable session, capability and user-data handlers and request log.
 */
export function mockFavoritesService() {
  const session = vi.fn<() => Promise<Response>>(() =>
    Promise.resolve(Response.json(identity)),
  );
  const capabilities = vi.fn<() => Promise<Response>>(() =>
    Promise.resolve(Response.json(capability)),
  );
  const post =
    vi.fn<
      (
        path: Parameters<typeof fetch>[0],
        body: unknown,
        init: RequestInit | undefined,
      ) => Promise<Response>
    >();
  const fetcher = vi.fn<typeof fetch>((path, init) => {
    if (path === "/v1/session") return session();
    if (path === "/v1/capabilities") return capabilities();
    return post(
      path,
      JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as unknown,
      init,
    );
  });
  const activate = (active: SessionIdentity) => {
    session.mockImplementation(() => Promise.resolve(Response.json(active)));
    vi.stubGlobal("localStorage", {
      getItem: () =>
        JSON.stringify({ device: active.device, csrf: "synthetic-grant" }),
    });
  };
  activate(identity);
  vi.stubGlobal("fetch", fetcher);
  return { session, capabilities, post, fetcher, activate };
}
