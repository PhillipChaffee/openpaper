import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./favorite-controls-fixture";
import { runFavoriteSync } from "./favorite-sync";
import { listResourceSummaries } from "./resources";
import { SessionRejected, sessionKey } from "./session";
import { first, guard } from "./favorite-sync-fixture";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

/** Hold a synthetic delivery until the test publishes its response.
 * @returns Deferred complete response for a single pass.
 */
function deferred() {
  let resolve: (value: "complete") => void = () => {};
  const promise = new Promise<"complete">((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("recovers existing offline enrollment and preserves explicit choice without a request", async () => {
  const ui = await setup({ verified: false, enrolled: true });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  expect(ui.original.preferences.favorite).toBe(true);
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(false);
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [false] });
  });
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
  ui.db.close();
});

it("coalesces a new explicit trigger during a pass without losing quick successive choices", async () => {
  const ui = await setup();
  const delivery = deferred();
  vi.mocked(runFavoriteSync).mockReturnValueOnce(delivery.promise);
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
  await vi.waitFor(() => {
    expect(runFavoriteSync).toHaveBeenCalledOnce();
  });
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(true);
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(false);
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [false] });
  });
  expect(runFavoriteSync).toHaveBeenCalledOnce();
  delivery.resolve("complete");
  await vi.waitFor(() => {
    expect(runFavoriteSync).toHaveBeenCalledTimes(2);
  });
  expect(ui.original.preferences.favorite).toBe(false);
  ui.retire();
  ui.db.close();
});

it("follows through on a separately requested choice when the preceding pass fails", async () => {
  const ui = await setup();
  let fail = () => {};
  const delivery = new Promise<"complete">((_, reject) => {
    fail = () => {
      reject(Error("First pass failed"));
    };
  });
  const mocked = vi.mocked(runFavoriteSync).mockReturnValueOnce(delivery);
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
  await vi.waitFor(() => {
    expect(mocked).toHaveBeenCalledOnce();
  });
  ui.original.preferences.toggle();
  await vi.waitFor(async () => {
    expect(await ui.store.view([first])).toMatchObject({ values: [true] });
  });
  fail();
  await vi.waitFor(() => {
    expect(mocked).toHaveBeenCalledTimes(2);
  });
  expect(await ui.store.view([first])).toMatchObject({ values: [true] });
  ui.retire();
  ui.db.close();
});

it("retires an in-flight pass after another tab revokes and reenrolls the same replica", async () => {
  const ui = await setup();
  const firstPass = deferred();
  const mocked = vi
    .mocked(runFavoriteSync)
    .mockReturnValueOnce(firstPass.promise);
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
  await vi.waitFor(() => {
    expect(mocked).toHaveBeenCalledOnce();
  });
  const old = mocked.mock.calls[0];
  if (!old) throw Error("Missing active pass");
  const [, request, token] = old;
  await ui.store.disable(token, guard);
  const next = await ui.store.enable([], guard);
  const key = [...ui.values.keys()].find((item) =>
    item.endsWith(":enrollment"),
  );
  ui.events.dispatchEvent(Object.assign(new Event("storage"), { key }));
  await vi.waitFor(() => {
    expect(request.signal?.aborted).toBe(true);
  });
  expect(() => {
    request.check();
  }).toThrow();
  firstPass.resolve("complete");
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/pending/iu);
  });
  expect(mocked).toHaveBeenCalledOnce();
  expect((await ui.store.view([])).token).toBe(next);
  ui.controller.sync();
  await vi.waitFor(() => {
    expect(mocked).toHaveBeenCalledTimes(2);
  });
  expect(mocked.mock.calls[1]?.[2]).toBe(next);
  ui.retire();
  ui.db.close();
});

it("invalidates superseded enable-disable-enable and never reuses the old pass", async () => {
  const ui = await setup();
  const firstPass = deferred();
  const mocked = vi
    .mocked(runFavoriteSync)
    .mockReturnValueOnce(firstPass.promise);
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
  await vi.waitFor(() => {
    expect(mocked).toHaveBeenCalledOnce();
  });
  const old = mocked.mock.calls[0];
  if (!old) throw Error("Missing active pass");
  ui.change(false);
  ui.change(true);
  expect(old[1].signal?.aborted).toBe(true);
  await vi.waitFor(async () => {
    expect((await ui.store.view([])).token).not.toBe(old[2]);
  });
  firstPass.resolve("complete");
  await vi.waitFor(() => {
    expect(mocked).toHaveBeenCalledTimes(2);
  });
  expect(mocked.mock.calls[1]?.[2]).not.toBe(old[2]);
  ui.retire();
  ui.db.close();
});

it("keeps stars local when explicit enrollment fails", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.original.preferences.toggle();
  vi.mocked(listResourceSummaries).mockRejectedValueOnce(
    Error("untrusted details"),
  );
  ui.change(true);
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(false);
  });
  expect(ui.original.preferences.favorite).toBe(true);
  expect(ui.status.value).toMatch(/unavailable/iu);
  expect(ui.status.value).not.toContain("untrusted details");
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
  ui.db.close();
});

it("leaves pending choices when writes fail and does not resume after a failed opt-out", async () => {
  const ui = await setup({ verified: false, enrolled: true });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  ui.db.close();
  ui.original.preferences.toggle();
  expect(ui.original.preferences.favorite).toBe(false);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/kept on this device/iu);
  });
  ui.change(false);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/could not save the change/iu);
  });
  ui.events.dispatchEvent(new Event("online"));
  expect(ui.checkbox.checked).toBe(false);
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
});

it("reports local choices for obsolete generations without claiming full sync", async () => {
  const ui = await setup({ enrolled: true });
  vi.mocked(runFavoriteSync).mockResolvedValueOnce("local-only");
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(
      /deleted or replaced articles stay on this device/iu,
    );
  });
  expect(runFavoriteSync).toHaveBeenCalledOnce();
  ui.retire();
  ui.db.close();
});

it("reports partial, unsupported and rejected passes without leaking server details or spinning", async () => {
  const ui = await setup();
  const mocked = vi
    .mocked(runFavoriteSync)
    .mockResolvedValueOnce("partial")
    .mockResolvedValueOnce("unsupported")
    .mockRejectedValueOnce(new SessionRejected("private details"));
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/download articles to continue/iu);
  });
  ui.controller.sync();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/does not support/iu);
  });
  ui.controller.sync();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/sign in again/iu);
  });
  expect(ui.status.value).not.toContain("private details");
  expect(mocked).toHaveBeenCalledTimes(3);
  ui.retire();
  ui.db.close();
});

it("resumes a verified enrollment on reconnect and suppresses replies from a retired selection", async () => {
  const ui = await setup();
  const delivery = deferred();
  const mocked = vi
    .mocked(runFavoriteSync)
    .mockReturnValueOnce(delivery.promise);
  ui.connection.onLine = false;
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
  await vi.waitFor(() => {
    expect(ui.original.preferences.favoriteName).toBe("Favorite");
  });
  expect(mocked).not.toHaveBeenCalled();
  ui.connection.onLine = true;
  ui.events.dispatchEvent(new Event("online"));
  await vi.waitFor(() => {
    expect(mocked).toHaveBeenCalledOnce();
  });
  ui.values.set(sessionKey, "null");
  ui.retire();
  delivery.resolve("complete");
  await Promise.resolve();
  expect(ui.status.value).toBe("");
  expect(mocked.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  ui.db.close();
});
