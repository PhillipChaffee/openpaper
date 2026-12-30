import { afterEach, expect, it, vi } from "vitest";
import { mountFavoriteView, setup } from "./favorite-controls-fixture";
import { favoriteIntents } from "./favorite-intents";
import { runFavoriteSync } from "./favorite-sync";
import {
  first,
  guard,
  mockFavoritesService,
  wirePage,
  wireReceipt,
  changesRoute,
  setRoute,
} from "./favorite-sync-fixture";
import { binding, entry } from "./favorites-transport-fixture";
import * as storage from "./storage";

const newer = {
  after: 0,
  entries: [{ ...first, revision: 2, favorite: false }],
  more: false,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

/** Mount with an empty opt-in so the first tap has no prior assignment.
 * @returns An offline reader with the initial row hydrated at revision zero.
 */
async function unstarred() {
  const ui = await setup();
  ui.retire();
  const token = await ui.store.enable([], guard);
  const tab = mountFavoriteView(ui.db, false);
  await vi.waitFor(() => {
    expect(tab.checkbox.checked).toBe(true);
  });
  return { ...ui, token, tab };
}

it("never recovers an interrupted first star over a newer remote unstar", async () => {
  const { db, store, token, tab } = await unstarred();
  tab.original.preferences.toggle();
  tab.retire();
  const saved = favoriteIntents(binding).read(token, first);
  expect(saved?.value).toBe(true);
  expect(await store.viewWithIntents([first])).toMatchObject({
    waiting: 0,
    receipts: [null],
  });
  await store.receive(token, newer, guard);
  const reopened = mountFavoriteView(db, true);
  await vi.waitFor(() => {
    expect(runFavoriteSync).toHaveBeenCalledOnce();
  });
  expect(await store.view([first])).toEqual({
    token,
    after: 2,
    values: [false],
    waiting: 0,
  });
  expect(reopened.original.preferences.favorite).toBe(false);
  reopened.original.preferences.toggle();
  await vi.waitFor(async () => {
    expect(await store.pending(token, 8)).toEqual([
      { ...first, expected_revision: 2, favorite: true },
    ]);
  });
  reopened.retire();
  db.close();
});

it.each(["live", "recovered"])(
  "checks the %s tap again after losing the commit race",
  async (mode) => {
    const { db, store, token, tab } = await unstarred();
    const commit = storage.commitRows;
    const race = vi
      .spyOn(storage, "commitRows")
      .mockImplementationOnce(async (database, keys, change) => {
        await store.receive(token, newer, guard);
        return commit(database, keys, change);
      });
    tab.original.preferences.toggle();
    if (mode === "recovered") tab.retire();
    const reader = mode === "recovered" ? mountFavoriteView(db, true) : tab;
    await vi.waitFor(() => {
      expect(race).toHaveBeenCalled();
      expect(reader.original.preferences.favorite).toBe(false);
    });
    expect(await store.view([first])).toEqual({
      token,
      after: 2,
      values: [false],
      waiting: 0,
    });
    reader.retire();
    db.close();
  },
);

it("blocks legacy, ambiguous, out-of-range and copied markers", async () => {
  const { db, values, token, tab } = await unstarred();
  tab.original.preferences.toggle();
  tab.retire();
  const intents = favoriteIntents(binding);
  const saved = intents.read(token, first);
  const key = [...values].find(([, raw]) => raw === saved?.raw)?.[0];
  if (!key || !saved) throw Error("Missing marker");
  const legacy = { token, id: saved.id, value: true };
  for (const raw of [
    JSON.stringify(legacy),
    saved.raw.replace('"revision":0', '"revision":1,"revision":0'),
    ...[-1, 0.5, 4294967296, "0"].map((revision) =>
      JSON.stringify({ ...legacy, revision, key }),
    ),
    intents.save(token, { ...first, generation: 2 }, true)?.raw ?? "",
  ]) {
    values.set(key, raw);
    expect(intents.read(token, first)).toBeUndefined();
  }
  db.close();
});

it("does not extend a live reversal across a later remote decision", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error("Missing enrollment");
  const [pending] = await ui.store.pending(token, 8);
  if (!pending) throw Error("Missing assignment");
  await ui.store.confirm(
    token,
    pending,
    { ...first, revision: 1, favorite: true },
    guard,
  );
  await ui.store.receive(
    token,
    {
      after: 0,
      entries: [{ ...first, revision: 3, favorite: true }],
      more: false,
    },
    guard,
  );
  ui.original.preferences.toggle();
  await vi.waitFor(() => {
    expect(ui.original.preferences.favorite).toBe(true);
  });
  expect(await ui.store.pending(token, 8)).toEqual([]);
  ui.retire();
  ui.db.close();
});

/** Hold the first post-assignment pull while running the real driver against synthetic HTTP.
 * @returns Requests in delivery order and a release for the delayed feed page.
 */
async function holdFirstStarFeed() {
  const mirror = localStorage;
  const service = mockFavoritesService();
  vi.stubGlobal("localStorage", mirror);
  const actual =
    await vi.importActual<typeof import("./favorite-sync")>("./favorite-sync");
  vi.mocked(runFavoriteSync).mockImplementation(actual.runFavoriteSync);
  const reversed = { ...first, revision: 2, favorite: false };
  let release = () => {};
  const held = new Promise<Response>((resolve) => {
    release = () => {
      resolve(wirePage(0, [entry]));
    };
  });
  service.post
    .mockResolvedValueOnce(wirePage(0, []))
    .mockResolvedValueOnce(wireReceipt(entry))
    .mockReturnValueOnce(held)
    .mockResolvedValueOnce(wireReceipt(reversed))
    .mockResolvedValueOnce(wirePage(1, [reversed]));
  return { service, release };
}

it("delivers a live reversal while the first confirmed star is still pulling its feed", async () => {
  const ui = await setup();
  const { service, release } = await holdFirstStarFeed();
  try {
    await vi.waitFor(() => {
      expect(ui.checkbox.disabled).toBe(false);
    });
    ui.change(true);
    await vi.waitFor(() => {
      expect(ui.status.value).toBe("Favorites synced.");
    });
    const { token } = await ui.store.view([]);
    if (!token) throw Error("Missing enrollment");
    ui.original.preferences.toggle();
    await vi.waitFor(() => {
      expect(service.post.mock.calls.map(([path]) => path)).toEqual([
        changesRoute,
        setRoute,
        changesRoute,
      ]);
    });
    expect(
      (await ui.store.viewWithIntents([first])).authority(first).revision,
    ).toBe(1);
    ui.original.preferences.toggle();
    await vi.waitFor(async () => {
      expect(await ui.store.pending(token, 8)).toEqual([
        { ...first, expected_revision: 1, favorite: false },
      ]);
    });
    release();
    await vi.waitFor(async () => {
      expect(await ui.store.view([first])).toEqual({
        token,
        after: 2,
        waiting: 0,
        values: [false],
      });
    });
    expect(service.post.mock.calls[3]).toMatchObject([
      setRoute,
      expect.objectContaining({
        ...first,
        expected_revision: 1,
        favorite: false,
      }),
      expect.anything(),
    ]);
    expect(ui.original.preferences.favorite).toBe(false);
  } finally {
    release();
    ui.retire();
    ui.db.close();
  }
});
