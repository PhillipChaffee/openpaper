import { vi } from "vitest";
import {
  mountFavorites,
  stopFavorites,
  type FavoriteControls,
} from "./favorite-controls";
import { folioPreferences } from "./folio-preferences";
import { runFavoriteSync } from "./favorite-sync";
import { listResourceSummaries } from "./resources";
import { openFavoriteSync, first, guard } from "./favorite-sync-fixture";
import { binding, identity } from "./favorites-transport-fixture";
import { sessionKey } from "./session";

vi.mock("./favorite-sync", () => ({ runFavoriteSync: vi.fn() }));
vi.mock("./resources", () => ({ listResourceSummaries: vi.fn() }));
const summary = {
  id: first.item,
  generation: first.generation,
  lifecycle: "Archived" as const,
  title: "Saved",
  url: null,
  folder: null,
  wordCount: 1,
};
export const later = {
  ...summary,
  title: "New generation",
  generation: first.generation + 1,
};
const grant = JSON.stringify({ device: identity.device, csrf: "synthetic" });
const synced = "complete";

/** Install isolated browser events and local preference mirror.
 * @returns Controllable device grant and browser connectivity.
 */
function browser() {
  const values = new Map([[sessionKey, grant]]);
  const events = new EventTarget();
  const connection = { onLine: true };
  vi.stubGlobal("window", events);
  vi.stubGlobal("navigator", connection);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  return { values, events, connection };
}

/** Open a replica with durable storage and a browser-owned checkbox.
 * @param options - Verification state and optional preexisting enrollment.
 * @param options.verified - Whether this mount was verified online.
 * @param options.enrolled - Whether to seed a previous explicit enrollment.
 * @returns Mounted test view and observable durable store.
 */
export async function setup(
  options: { verified?: boolean; enrolled?: boolean } = {},
) {
  const { verified = true, enrolled = false } = options;
  const { db, store } = await openFavoriteSync();
  if (enrolled) await store.enable([first], guard);
  const environment = browser();
  vi.mocked(listResourceSummaries).mockResolvedValue([summary]);
  vi.mocked(runFavoriteSync).mockResolvedValue(synced);
  return { db, store, ...environment, ...mountFavoriteView(db, verified) };
}

/** Reopen the same browser database and local storage after retiring a view.
 * @param db - Replica database kept across the simulated reload.
 * @param verified - Whether this mount was verified online.
 * @returns Recreated view controls and observed row.
 */
export function mountFavoriteView(db: IDBDatabase, verified: boolean) {
  const checkbox = {
    disabled: true,
    checked: false,
    isConnected: true,
    onchange: null as null | (() => void),
  };
  const status = { value: "" };
  let selected = true;
  const controller = mountFavorites(
    db,
    {
      checkbox: checkbox as unknown as HTMLInputElement,
      status: status as HTMLOutputElement,
    },
    { binding, identity, current: () => selected, verified },
  );
  const repaint = vi.fn();
  const original = row(summary, controller);
  controller.present([original], repaint);
  const change = (checked: boolean) => {
    checkbox.checked = checked;
    checkbox.onchange?.();
  };
  const retire = () => {
    selected = false;
    stopFavorites(
      checkbox as unknown as HTMLInputElement,
      status as HTMLOutputElement,
    );
  };
  return {
    checkbox,
    status,
    controller,
    original,
    row: (article: typeof summary) => row(article, controller),
    change,
    retire,
    repaint,
  };
}
/** Build a row using the real local favorite mirror and explicit toggle path.
 * @param article - Confirmed article generation shown in the synthetic reader.
 * @param controller - Favorite controls owned by this reader selection.
 * @returns A row whose paint and preference state are observable.
 */
function row(article: typeof summary, controller: FavoriteControls) {
  const preferences = folioPreferences(binding, article, (favorite) => {
    controller.choose(
      { item: article.id, generation: article.generation },
      favorite,
    );
  });
  return {
    summary: article,
    preferences,
    favoriteChanged: vi.fn(
      (favorite: boolean | null, enrolled: boolean, ready?: boolean) => {
        preferences.setSynchronized(favorite, enrolled, ready);
      },
    ),
  };
}
