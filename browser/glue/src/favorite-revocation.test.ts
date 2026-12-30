import { afterEach, expect, it, vi } from "vitest";
import { mountFavoriteView, setup } from "./favorite-controls-fixture";
import { runFavoriteSync } from "./favorite-sync";
import { binding } from "./favorites-transport-fixture";
import { guard } from "./favorite-sync-fixture";
import { confirmedScope } from "./confirmed";
import { favoriteRevocations } from "./favorite-revocations";
import { commitRows, readCheckpoint } from "./storage";

const prefix = "openpaper:favorites-revoke:1:";
const marker = (token: string) =>
  prefix + JSON.stringify(confirmedScope(binding)) + ":" + token;

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("honors an explicit opt-out after immediate retirement and verified reload", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  ui.change(false);
  ui.retire();
  const reopened = mountFavoriteView(ui.db, true);
  await vi.waitFor(() => {
    expect(reopened.checkbox.disabled).toBe(false);
  });
  expect(reopened.checkbox.checked).toBe(false);
  expect(reopened.original.preferences.favorite).toBe(true);
  expect((await ui.store.view([])).token).toBeNull();
  expect(runFavoriteSync).not.toHaveBeenCalled();
  reopened.retire();
  ui.db.close();
});

it("does not leave an enrollment after opt-in and opt-out before a token is available", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  ui.change(true);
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

it("starts exact durable opt-out before reload even when marker storage is denied", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const write = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key.startsWith(prefix)) throw Error("Marker denied");
    write(key, value);
  });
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

it("blocks an already active sibling pass as soon as its exact revocation is recorded", async () => {
  const ui = await setup({ enrolled: true });
  let finish = () => {};
  vi.mocked(runFavoriteSync).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => {
          resolve("complete");
        };
      }),
  );
  await vi.waitFor(() => {
    expect(runFavoriteSync).toHaveBeenCalledOnce();
  });
  const request = vi.mocked(runFavoriteSync).mock.calls[0];
  if (!request) throw Error("Missing active pass");
  ui.values.set(marker(request[2]), "off");
  expect(() => {
    request[1].check();
  }).toThrow();
  ui.retire();
  finish();
  const reopened = mountFavoriteView(ui.db, true);
  await vi.waitFor(() => {
    expect(reopened.checkbox.disabled).toBe(false);
  });
  expect(reopened.checkbox.checked).toBe(false);
  expect(runFavoriteSync).toHaveBeenCalledOnce();
  reopened.retire();
  ui.db.close();
});

it("never applies a stale revocation marker to a replacement enrollment", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error("Missing enrollment");
  ui.retire();
  await ui.store.revoke(token);
  const replacement = await ui.store.enable([], guard);
  ui.values.set(marker(token), "off");
  await ui.store.revoke(token);
  const reopened = mountFavoriteView(ui.db, true);
  await vi.waitFor(() => {
    expect(reopened.checkbox.checked).toBe(true);
  });
  expect((await ui.store.view([])).token).toBe(replacement);
  expect(vi.mocked(runFavoriteSync).mock.calls[0]?.[2]).toBe(replacement);
  reopened.retire();
  ui.db.close();
});

it("shares one exact pending retirement and rejects invalid or corrupt enrollment records", async () => {
  const ui = await setup({ enrolled: true, verified: false });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  const { token } = await ui.store.view([]);
  if (!token) throw Error("Missing enrollment");
  const revocations = favoriteRevocations(binding, ui.store, () => {});
  const retirement = revocations.retire(token);
  expect(revocations.marked(token)).toBe(true);
  expect(revocations.retire(token)).toBe(retirement);
  await retirement;
  expect(revocations.marked(token)).toBe(false);
  ui.retire();
  await expect(ui.store.revoke("bad")).rejects.toThrow();
  await expect(ui.store.enable([], guard, "bad")).rejects.toThrow();
  const latest = await ui.store.enable([], guard);
  const scope = ["favorites-v1", ...confirmedScope(binding)];
  const { generation } = await readCheckpoint(ui.db, scope, ["enrollment"]);
  await commitRows(ui.db, scope, {
    expected: generation,
    rows: [["enrollment", { token: latest, after: "corrupt", pending: [] }]],
  });
  await expect(ui.store.revoke(latest)).rejects.toThrow(
    "Invalid stored Favorites",
  );
  ui.db.close();
});

it("fails closed for network delivery when the revocation marker cannot be read", async () => {
  const ui = await setup({ enrolled: true });
  const read = localStorage.getItem.bind(localStorage);
  vi.spyOn(localStorage, "getItem").mockImplementation((key) => {
    if (key.startsWith(prefix)) throw Error("Marker denied");
    return read(key);
  });
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  expect(ui.status.value).toMatch(/unavailable/iu);
  expect(ui.original.preferences.favoriteReady).toBe(true);
  expect(runFavoriteSync).not.toHaveBeenCalled();
  ui.retire();
  ui.db.close();
});
