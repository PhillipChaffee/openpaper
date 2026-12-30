import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./favorite-controls-fixture";
import { runFavoriteSync } from "./favorite-sync";
import { listResourceSummaries } from "./resources";
import { first, guard } from "./favorite-sync-fixture";
import { sessionKey } from "./session";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("reconciles a cross-tab decision and opt-out without issuing preference requests", async () => {
  const ui = await setup({ verified: false, enrolled: true });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error("Missing enrollment");
  ui.original.preferences.toggle();
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [false] });
  });
  const announcement = [...ui.values.keys()].find((key) =>
    key.startsWith("openpaper:favorites:"),
  );
  if (!announcement) throw Error("Missing preference announcement");
  await ui.store.choose(token, first, true, guard);
  ui.events.dispatchEvent(
    Object.assign(new Event("storage"), { key: "unrelated" }),
  );
  expect(ui.original.preferences.favorite).toBe(false);
  ui.events.dispatchEvent(
    Object.assign(new Event("storage"), { key: announcement }),
  );
  await vi.waitFor(() => {
    expect(ui.original.preferences.favorite).toBe(true);
  });
  await ui.store.disable(token, guard);
  ui.events.dispatchEvent(
    Object.assign(new Event("storage"), { key: announcement + ":enrollment" }),
  );
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(false);
  });
  expect(ui.original.preferences.favorite).toBe(true);
  expect(ui.status.value).toMatch(/accepted server copies/iu);
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
  ui.db.close();
});

it("coalesces immediate consent reversals and revokes a delayed initial attempt", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
  ui.change(false);
  ui.change(true);
  await vi.waitFor(() => {
    expect(runFavoriteSync).toHaveBeenCalledOnce();
  });
  ui.change(false);
  await vi.waitFor(async () => {
    expect((await ui.store.view([])).token).toBeNull();
  });
  let release = () => {};
  const start = vi.fn();
  vi.mocked(listResourceSummaries).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => {
          resolve([ui.original.summary]);
        };
        start();
      }),
  );
  ui.change(true);
  await vi.waitFor(() => {
    expect(start).toHaveBeenCalledOnce();
  });
  ui.change(false);
  release();
  await vi.waitFor(async () => {
    expect((await ui.store.view([])).token).toBeNull();
  });
  expect(runFavoriteSync).toHaveBeenCalledOnce();
  expect(ui.checkbox.checked).toBe(false);
  ui.retire();
  ui.db.close();
});

it("retains pending work when delivery fails and ignores edits after grant replacement", async () => {
  const ui = await setup();
  vi.mocked(runFavoriteSync).mockRejectedValueOnce(
    Error("private transport response"),
  );
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/pending/iu);
    expect(runFavoriteSync).toHaveBeenCalledOnce();
  });
  expect(ui.status.value).not.toContain("private transport response");
  ui.values.set(sessionKey, "malformed");
  expect(ui.controller.current()).toBe(false);
  ui.controller.choose(first, true);
  ui.controller.sync();
  expect(runFavoriteSync).toHaveBeenCalledOnce();
  ui.retire();
  ui.db.close();
});
