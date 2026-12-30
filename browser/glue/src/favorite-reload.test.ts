import { afterEach, expect, it, vi } from "vitest";
import { mountFavoriteView, setup } from "./favorite-controls-fixture";
import { runFavoriteSync } from "./favorite-sync";
import { first, guard } from "./favorite-sync-fixture";
import { binding } from "./favorites-transport-fixture";
import { favoriteIntents } from "./favorite-intents";

const missingEnrollment = "Missing enrollment";
const intentPrefix = "openpaper:favorites-intent:";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("releases the initially disabled star for local use when enrollment hydration fails", async () => {
  const ui = await setup({ enrolled: true });
  expect(ui.original.preferences.favoriteReady).toBe(false);
  ui.db.close();
  await vi.waitFor(() => {
    expect(ui.original.preferences.favoriteReady).toBe(true);
  });
  expect(ui.status.value).toMatch(/unavailable/iu);
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(true);
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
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

it("keeps only the latest marker and recognizes an already durable choice on reload", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error(missingEnrollment);
  const intents = favoriteIntents(binding);
  const earlier = intents.save(token, first, false);
  const latest = intents.save(token, first, true);
  if (!earlier || !latest) throw Error("Missing intent");
  expect(intents.matches(token, first, earlier)).toBe(false);
  expect(intents.read(token, first)).toEqual(latest);
  await ui.store.choose(token, first, true, guard, latest.id);
  const before = await ui.store.pending(token, 8);
  ui.retire();
  const reopened = mountFavoriteView(ui.db, false);
  await vi.waitFor(() => {
    expect(reopened.checkbox.checked).toBe(true);
  });
  expect(intents.read(token, first)).toEqual(latest);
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
  if (!token) throw Error(missingEnrollment);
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
    if (key.startsWith(intentPrefix)) throw Error("Local storage denied");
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

it("does not replay an already committed local backup over a newer remote decision", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error(missingEnrollment);
  const [initial] = await ui.store.pending(token, 8);
  if (!initial) throw Error("Missing initial assignment");
  await ui.store.confirm(
    token,
    initial,
    { ...first, revision: 1, favorite: true },
    guard,
  );
  vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
    throw Error("Backup removal denied");
  });
  ui.original.preferences.toggle();
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [false] });
  });
  const [choice] = await ui.store.pending(token, 8);
  if (!choice) throw Error("Missing false assignment");
  await ui.store.confirm(
    token,
    choice,
    { ...first, revision: 2, favorite: false },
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
  const saved = favoriteIntents(binding).read(token, first);
  if (!saved) throw Error("Missing retained local intent");
  await ui.store.choose(token, first, false, guard, saved.id);
  ui.retire();
  const reopened = mountFavoriteView(ui.db, false);
  await vi.waitFor(() => {
    expect(reopened.checkbox.checked).toBe(true);
  });
  expect(reopened.original.preferences.favorite).toBe(true);
  expect(await ui.store.view([first])).toMatchObject({
    values: [true],
    waiting: 0,
  });
  reopened.retire();
  ui.db.close();
});

it("retains the consumed receipt even when a subsequent choice cannot write a backup", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error(missingEnrollment);
  const write = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
    throw Error("Backup removal denied");
  });
  ui.original.preferences.toggle();
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [false] });
  });
  const saved = favoriteIntents(binding).read(token, first);
  if (!saved) throw Error("Missing retained local intent");
  vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key.startsWith(intentPrefix)) throw Error("Backup storage denied");
    write(key, value);
  });
  ui.original.preferences.toggle();
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [true] });
  });
  expect((await ui.store.viewWithIntents([first])).receipts).toEqual([
    saved.id,
  ]);
  ui.retire();
  const reopened = mountFavoriteView(ui.db, false);
  await vi.waitFor(() => {
    expect(reopened.checkbox.checked).toBe(true);
  });
  expect(reopened.original.preferences.favorite).toBe(true);
  reopened.retire();
  ui.db.close();
});

it("refuses a captured intent replaced by another tab while its transaction is reading", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error(missingEnrollment);
  const intents = favoriteIntents(binding);
  const read = localStorage.getItem.bind(localStorage);
  let checks = 0;
  vi.spyOn(localStorage, "getItem").mockImplementation((key) => {
    if (key.startsWith(intentPrefix) && ++checks === 3)
      intents.save(token, first, true);
    return read(key);
  });
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(false);
  await vi.waitFor(() => {
    expect(ui.original.preferences.favorite).toBe(true);
  });
  expect(await ui.store.view([first])).toMatchObject({ values: [true] });
  expect(intents.read(token, first)?.value).toBe(true);
  ui.retire();
  ui.db.close();
});

it("consumes a previously unqueued backup when the next explicit tap cannot replace it", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error(missingEnrollment);
  vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
    throw Error("Removal denied");
  });
  ui.original.preferences.toggle();
  const saved = favoriteIntents(binding).read(token, first);
  if (!saved) throw Error("Missing intent");
  const write = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key.startsWith(intentPrefix)) throw Error("Backup storage denied");
    write(key, value);
  });
  ui.original.preferences.toggle();
  await vi.waitFor(async () => {
    expect(await ui.store.viewWithIntents([first])).toMatchObject({
      values: [true],
      receipts: [saved.id],
    });
  });
  ui.retire();
  const reopened = mountFavoriteView(ui.db, false);
  await vi.waitFor(() => {
    expect(reopened.checkbox.checked).toBe(true);
  });
  expect(reopened.original.preferences.favorite).toBe(true);
  reopened.retire();
  ui.db.close();
});

it("does not overwrite a newer durable receipt when a replacement backup disappears", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error(missingEnrollment);
  const intents = favoriteIntents(binding);
  const previous = intents.save(token, first, false);
  if (!previous) throw Error("Missing backup");
  const newer = crypto.randomUUID();
  await ui.store.choose(token, first, true, guard, newer);
  vi.spyOn(localStorage, "setItem").mockImplementation(() => {
    throw Error("Backup denied");
  });
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(false);
  const key = [...ui.values].find(([, raw]) => raw === previous.raw)?.[0];
  if (!key) throw Error("Missing backup key");
  ui.values.delete(key);
  await vi.waitFor(() => {
    expect(ui.original.preferences.favorite).toBe(true);
  });
  expect(await ui.store.viewWithIntents([first])).toMatchObject({
    values: [true],
    receipts: [newer],
  });
  ui.retire();
  ui.db.close();
});
