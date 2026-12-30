import { afterEach, expect, it, vi } from "vitest";
import { setup, mountFavoriteView } from "./favorite-controls-fixture";
import { guard, first } from "./favorite-sync-fixture";
import { binding } from "./favorites-transport-fixture";
import { favoriteIntents } from "./favorite-intents";
import { favoriteConsent } from "./favorite-consent";
import { favoriteRevocations } from "./favorite-revocations";
import { runFavoriteSync } from "./favorite-sync";
import * as storage from "./storage";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Hold one enabled enrollment read without replacing authoritative storage.
 * @param skip - Number of earlier enabled reads belonging to enrollment negotiation.
 * @returns Controls for the next readback.
 */
function holdReadback(skip = 0) {
  const read = storage.readCheckpoint;
  let remaining = skip;
  let reached = false;
  let release = () => {};
  let fail = () => {};
  const held = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = () => {
      reject(Error("Readback unavailable"));
    };
  });
  vi.spyOn(storage, "readCheckpoint").mockImplementation(async (...args) => {
    const result = await read(...args);
    const [stored] = result.values;
    if (
      !reached &&
      args[2][0] === "enrollment" &&
      typeof stored === "object" &&
      stored &&
      "token" in stored &&
      stored.token
    ) {
      if (remaining > 0) --remaining;
      else {
        reached = true;
        await held;
      }
    }
    return result;
  });
  return { reached: () => reached, release, fail };
}

it("revokes the actual enrollment while adoption readback is delayed", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  const delayed = holdReadback();
  ui.change(true);
  await vi.waitFor(() => {
    expect(delayed.reached()).toBe(true);
  });
  expect(ui.original.preferences.favoriteReady).toBe(false);
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.change(false);
  await vi.waitFor(async () => {
    expect((await ui.store.view([])).token).toBeNull();
  });
  delayed.release();
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(false);
  });
  expect(ui.original.preferences.favoriteReady).toBe(true);
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
  ui.db.close();
});

it("revokes the sibling enrollment returned by enable rather than the local proposal", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  const sibling = await ui.store.enable([], guard);
  const delayed = holdReadback(1);
  ui.change(true);
  await vi.waitFor(() => {
    expect(delayed.reached()).toBe(true);
  });
  expect((await ui.store.view([])).token).toBe(sibling);
  ui.change(false);
  await vi.waitFor(async () => {
    expect((await ui.store.view([])).token).toBeNull();
  });
  delayed.release();
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
  ui.db.close();
});

it("retires a joined enrollment reported after the user already reversed the pending opt-in", async () => {
  const ui = await setup({ verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.retire();
  const sibling = await ui.store.enable([], guard);
  let reached = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delayed: typeof ui.store = {
    ...ui.store,
    enable: async (...[stars, check, proposal, selected]) => {
      const actual = await ui.store.enable(stars, check, proposal);
      reached = true;
      await held;
      selected?.(actual);
      return actual;
    },
  };
  const consent = favoriteConsent(
    {
      db: ui.db,
      binding,
      store: delayed,
      revocations: favoriteRevocations(binding, ui.store, () => {}),
    },
    {
      current: () => true,
      rows: () => [],
      begin: vi.fn(),
      failed: vi.fn(),
      complete: () => Promise.resolve(),
      notify: vi.fn(),
    },
  );
  consent.change(true, null);
  await vi.waitFor(() => {
    expect(reached).toBe(true);
  });
  consent.change(false, null);
  expect((await ui.store.view([])).token).toBe(sibling);
  release();
  await consent.settled();
  expect((await ui.store.view([])).token).toBeNull();
  ui.db.close();
});

it("cannot replace the pending marker of a newer exact enrollment from an old tab", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error("Missing enrollment");
  await ui.store.revoke(token);
  const replacement = await ui.store.enable([], guard);
  const intents = favoriteIntents(binding);
  const latest = intents.save(replacement, first, true);
  ui.original.preferences.toggle();
  expect(intents.read(replacement, first)).toEqual(latest);
  ui.retire();
  const reopened = mountFavoriteView(ui.db, false);
  await vi.waitFor(() => {
    expect(reopened.checkbox.checked).toBe(true);
  });
  expect(reopened.original.preferences.favorite).toBe(true);
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [true] });
  });
  reopened.retire();
  ui.db.close();
});

it("keeps the original token available for opt-out when local adoption fails", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  const delayed = holdReadback();
  ui.change(true);
  await vi.waitFor(() => {
    expect(delayed.reached()).toBe(true);
  });
  expect(ui.original.preferences.favoriteReady).toBe(false);
  delayed.fail();
  await vi.waitFor(() => {
    expect(ui.original.preferences.favoriteReady).toBe(true);
  });
  expect(ui.status.value).toMatch(/unavailable/iu);
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.change(false);
  ui.retire();
  const reopened = mountFavoriteView(ui.db, true);
  await vi.waitFor(() => {
    expect(reopened.checkbox.disabled).toBe(false);
  });
  expect(reopened.checkbox.checked).toBe(false);
  expect((await ui.store.view([])).token).toBeNull();
  expect(runFavoriteSync).not.toHaveBeenCalled();
  reopened.retire();
  ui.db.close();
});

it("retains consent reversals accepted during local adoption without revoking a new enrollment", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  const delayed = holdReadback();
  ui.change(true);
  await vi.waitFor(() => {
    expect(delayed.reached()).toBe(true);
  });
  const old = (await ui.store.view([])).token;
  ui.change(false);
  ui.change(true);
  expect(ui.original.preferences.favoriteReady).toBe(false);
  delayed.release();
  await vi.waitFor(() => {
    expect(runFavoriteSync).toHaveBeenCalledOnce();
  });
  const replacement = (await ui.store.view([])).token;
  expect(replacement).not.toBeNull();
  expect(replacement).not.toBe(old);
  expect(ui.original.preferences.favoriteReady).toBe(true);
  ui.retire();
  ui.db.close();
});
