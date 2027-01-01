import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { mountSession } from "./session-ui";
import { controls } from "./session-ui-fixture";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { cacheKey, sessionKey } from "./session";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
await initializeStore({ module_or_path: browserStoreBinary() });
const { mount } = vi.hoisted(() => ({ mount: vi.fn() }));
vi.mock("./account-picker", () => ({ mountAccountPicker: mount }));
const u = "11111111-1111-4111-8111-111111111111";
const identity = {
  server: "server:" + u,
  account: "account:" + u,
  library: "library:" + u,
  epoch: "incarnation:" + u,
  device: "device:" + u,
};

/** Mount a verified reader, then disconnect all subsequent session checks.
 * @returns Synthetic browser controls and service.
 */
async function reader() {
  const ui = controls();
  const db = await openStore("session-logout", () => {});
  const network = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(identity))
    .mockRejectedValue(new TypeError("Offline"));
  vi.stubGlobal("fetch", network);
  mount.mockClear();
  ui.grant(identity.device);
  await mountSession(db);
  expect(mount).toHaveBeenCalledOnce();
  return { ui, db, network };
}

/** Simulate a browser that denies storage access. */
function denied(): never {
  throw Error("Storage denied");
}

it.each([204, 401])(
  "retires the mounted account on logout %i even if writes and removal fail",
  async (status) => {
    const { ui, db, network } = await reader();
    try {
      const saved = new Map(ui.memory);
      network.mockResolvedValueOnce(new Response(null, { status }));
      vi.spyOn(localStorage, "setItem").mockImplementation(denied);
      vi.spyOn(localStorage, "removeItem").mockImplementation(denied);
      await ui.logout.onclick();
      expect(ui.memory).toEqual(saved);
      expect(ui.logout.hidden).toBe(true);
      expect(ui.form.hidden).toBe(false);
      vi.restoreAllMocks();
      ui.change(sessionKey);
      await vi.waitFor(() => {
        expect(ui.status.value).toContain("storage is unavailable");
      });
      expect(mount).toHaveBeenCalledOnce();
      network.mockResolvedValueOnce(new Response(null, { status: 401 }));
      ui.change(sessionKey);
      await vi.waitFor(() => {
        expect(ui.status.value).toBe("Signed out.");
      });
      expect(ui.memory.get(cacheKey)).toBe("null");
      expect(mount).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      db.close();
    }
  },
);

it("clears the grant independently when the saved identity cannot be written", async () => {
  const { ui, db, network } = await reader();
  try {
    network.mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(denied);
    await ui.logout.onclick();
    expect(ui.memory.has(cacheKey)).toBe(false);
    expect(ui.memory.get(sessionKey)).toBe("null");
    expect(mount).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});

it("preserves a newer login while the logout request is in flight", async () => {
  const { ui, db, network } = await reader();
  try {
    const peer = {
      ...identity,
      device: identity.device.replace("1111", "2222"),
    };
    network.mockImplementationOnce(() => {
      ui.grant(peer.device);
      ui.memory.set(cacheKey, JSON.stringify(peer));
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    await ui.logout.onclick();
    expect(ui.memory.get(sessionKey)).toContain(peer.device);
    expect(ui.memory.get(cacheKey)).toBe(JSON.stringify(peer));
  } finally {
    db.close();
  }
});

it.each(["rejected", "disconnected"])(
  "keeps the verified saved account after a %s logout",
  async (failure) => {
    const { ui, db, network } = await reader();
    try {
      const saved = new Map(ui.memory);
      if (failure === "rejected")
        network.mockResolvedValueOnce(new Response(null, { status: 403 }));
      await ui.logout.onclick();
      expect(ui.memory).toEqual(saved);
      expect(mount).toHaveBeenLastCalledWith(
        db,
        expect.anything(),
        expect.objectContaining({ cachedIdentity: identity }),
      );
    } finally {
      db.close();
    }
  },
);

it("retires the account before the first read after accepted logout", async () => {
  const { ui, db, network } = await reader();
  try {
    network.mockImplementationOnce(() => {
      vi.spyOn(localStorage, "getItem").mockImplementationOnce(denied);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    await ui.logout.onclick();
    expect(ui.logout.hidden).toBe(true);
    expect(ui.status.value).toContain("storage is unavailable");
    expect(mount).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});

it("keeps a replacement grant and cache during failed logout cleanup", async () => {
  const { ui, db, network } = await reader();
  try {
    network.mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      ui.grant("replacement");
      ui.memory.set(cacheKey, "replacement cache");
      return denied();
    });
    await ui.logout.onclick();
    expect(ui.memory.get(sessionKey)).toContain("replacement");
    expect(ui.memory.get(cacheKey)).toBe("replacement cache");
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});
