import { afterEach, expect, it, vi } from "vitest";
import { mountFavoriteView, setup } from "./favorite-controls-fixture";
import { runFavoriteSync } from "./favorite-sync";
import { first, guard } from "./favorite-sync-fixture";
import { binding } from "./favorites-transport-fixture";
import { favoriteIntents } from "./favorite-intents";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("recovers an immediate reload after the newest offline choice before the durable queue writes", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  ui.original.preferences.toggle();
  ui.original.preferences.toggle();
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(false);
  ui.retire();
  const reopened = mountFavoriteView(ui.db, false);
  await vi.waitFor(() => {
    expect(reopened.checkbox.checked).toBe(true);
  });
  expect(reopened.original.preferences.favorite).toBe(false);
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [false] });
  });
  expect(runFavoriteSync).not.toHaveBeenCalled();
  reopened.retire();
  ui.db.close();
});

it("clears only the matching intent and recognizes an already durable choice on reload", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error("Missing enrollment");
  const intents = favoriteIntents(binding);
  const earlier = intents.save(token, first, false);
  const latest = intents.save(token, first, true);
  if (!earlier || !latest) throw Error("Missing intent");
  intents.clear(token, first, earlier);
  expect(intents.read(token, first)).toEqual(latest);
  const before = await ui.store.pending(token, 8);
  ui.retire();
  const reopened = mountFavoriteView(ui.db, false);
  await vi.waitFor(() => {
    expect(reopened.checkbox.checked).toBe(true);
  });
  expect(intents.read(token, first)).toBeUndefined();
  expect(await ui.store.pending(token, 8)).toEqual(before);
  reopened.retire();
  ui.db.close();
});

it("ignores revoked enrollment intents and malformed records for the current generation", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error("Missing enrollment");
  const intents = favoriteIntents(binding);
  intents.save(token, first, false);
  ui.retire();
  await ui.store.disable(token, guard);
  const replacement = await ui.store.enable([], guard);
  const malformed = intents.save(replacement, first, true);
  const key = [...ui.values].find(([, raw]) => raw === malformed?.raw)?.[0];
  if (!key) throw Error("Missing intent key");
  ui.values.set(key, JSON.stringify({ value: true, fake: "unknown" }));
  const reopened = mountFavoriteView(ui.db, false);
  await vi.waitFor(() => {
    expect(reopened.checkbox.checked).toBe(true);
  });
  expect(await ui.store.pending(replacement, 8)).toEqual([]);
  expect(runFavoriteSync).not.toHaveBeenCalled();
  reopened.retire();
  ui.db.close();
});

it("keeps the authoritative offline choice usable when local intent storage is denied", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const write = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key.startsWith("openpaper:favorites-intent:"))
      throw Error("Local storage denied");
    write(key, value);
  });
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(false);
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [false] });
  });
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
  ui.db.close();
});
