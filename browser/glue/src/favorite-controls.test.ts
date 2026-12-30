import { afterEach, expect, it, vi } from "vitest";
import { setup, later } from "./favorite-controls-fixture";
import { runFavoriteSync } from "./favorite-sync";
import { first, guard } from "./favorite-sync-fixture";
import { listResourceSummaries } from "./resources";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a genuine confirmed archived star local until explicitly enrolled", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(true);
  expect(ui.original.preferences.favoriteName).toBe("Favorite on this device");
  expect(await ui.store.view([first])).toMatchObject({
    token: null,
    values: [null],
  });
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.change(true);
  await vi.waitFor(() => {
    expect(runFavoriteSync).toHaveBeenCalledOnce();
  });
  expect(await ui.store.view([first])).toMatchObject({
    values: [true],
    waiting: 1,
  });
  expect(ui.original.preferences.favoriteName).toBe("Favorite");
  ui.change(false);
  await vi.waitFor(async () => {
    expect(await ui.store.view([])).toMatchObject({ token: null });
  });
  expect(ui.original.preferences.favorite).toBe(true);
  expect(ui.original.preferences.favoriteName).toBe("Favorite on this device");
  expect(ui.status.value).toMatch(/accepted|server|remote/u);
  ui.retire();
  ui.db.close();
});

it("queues cache-only choices and reconciles a later confirmed generation without uploading", async () => {
  const ui = await setup({ verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
  await vi.waitFor(async () => {
    expect((await ui.store.view([])).token).not.toBeNull();
  });
  const token = (await ui.store.view([])).token;
  if (!token) throw Error("Missing enrollment");
  await ui.store.choose(
    token,
    { item: later.id, generation: later.generation },
    true,
    guard,
  );
  const arriving = ui.row(later);
  ui.controller.present([ui.original, arriving], ui.repaint);
  await vi.waitFor(() => {
    expect(arriving.preferences.favorite).toBe(true);
  });
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(true);
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [true] });
  });
  ui.events.dispatchEvent(new Event("online"));
  expect(runFavoriteSync).not.toHaveBeenCalled();
  expect(ui.status.value).toMatch(/offline|reload|reconnect/iu);
  ui.retire();
  ui.db.close();
});

it("loads retained enrollment on a verified mount and preserves a choice before hydration", async () => {
  const ui = await setup({ enrolled: true });
  ui.original.preferences.toggle();
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(false);
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [false] });
  });
  await vi.waitFor(() => {
    expect(runFavoriteSync).toHaveBeenCalled();
    expect(ui.checkbox.checked).toBe(true);
  });
  expect(ui.original.preferences.favorite).toBe(false);
  ui.retire();
  ui.db.close();
});

it("keeps choices made before hydration local when the replica has never enrolled", async () => {
  const ui = await setup();
  expect(ui.checkbox.disabled).toBe(true);
  ui.original.preferences.toggle();
  ui.original.preferences.toggle();
  ui.original.preferences.toggle();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  expect(ui.original.preferences.favorite).toBe(true);
  expect(await ui.store.view([first])).toMatchObject({
    token: null,
    values: [null],
  });
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
  ui.db.close();
});

it("enrolls only confirmed local stars including a confirmed generation not painted in the current view", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  const confirmed = ui.row(later);
  confirmed.preferences.toggle();
  vi.mocked(listResourceSummaries).mockResolvedValueOnce([
    ui.original.summary,
    later,
  ]);
  ui.change(true);
  await vi.waitFor(async () => {
    expect(
      await ui.store.view([{ item: later.id, generation: later.generation }]),
    ).toMatchObject({ values: [true] });
  });
  expect(await ui.store.view([first])).toMatchObject({ values: [null] });
  ui.retire();
  ui.db.close();
});
