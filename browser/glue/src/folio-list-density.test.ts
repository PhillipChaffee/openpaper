import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { mountSession } from "./session-ui";
import { controls } from "./session-ui-fixture";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { cacheKey, sessionKey } from "./session";
import { identity } from "./favorites-transport-fixture";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";

await initializeStore({ module_or_path: browserStoreBinary() });
vi.mock("./account-picker", () => ({ mountAccountPicker: vi.fn() }));

/** Model the replacement of the installed settings template during a session change.
 * @returns Access to the currently attached checkbox and simulated session controls.
 */
function densitySettings() {
  const ui = controls();
  ui.memory.set(cacheKey, JSON.stringify(identity));
  ui.grant(identity.device);
  const checkbox = () => ({
    checked: false,
    disabled: true,
    isConnected: true,
    onchange: () => {},
  });
  let mounted: ReturnType<typeof checkbox> | undefined;
  ui.map.set("#session-library", {
    localName: "section",
    replaceChildren(fragment?: unknown) {
      if (mounted) mounted.isConnected = false;
      mounted = fragment ? checkbox() : undefined;
    },
    querySelector: (selector: string) =>
      selector === "#condensed-list" ? mounted : null,
  });
  return {
    ...ui,
    density: () => {
      if (!mounted) throw Error("Missing density control");
      return mounted;
    },
  };
}

const densityKey = "openpaper:browser:condensed-list:1";

it("restores a local list choice offline and accepts sibling edits, removal and clearing", async () => {
  const ui = densitySettings();
  const listeners = vi.spyOn(window, "addEventListener");
  const offline = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new TypeError("Offline"));
  vi.stubGlobal("fetch", offline);
  const db = await openStore("session-density", () => {});
  const changed = (key: string | null, storageArea: unknown = localStorage) =>
    window.dispatchEvent(
      Object.assign(new Event("storage"), { key, storageArea }),
    );
  try {
    await mountSession(db);
    const control = ui.density();
    const subscriptions = listeners.mock.calls.length;
    expect(control.disabled).toBe(false);
    expect(control.checked).toBe(false);
    expect(ui.memory.has(densityKey)).toBe(false);
    const before = new Map(ui.memory);
    control.checked = true;
    control.onchange();
    expect(ui.memory).toEqual(before.set(densityKey, "true"));
    ui.change(sessionKey);
    await vi.waitFor(() => {
      expect(ui.density()).not.toBe(control);
    });
    const fresh = ui.density();
    expect(listeners).toHaveBeenCalledTimes(subscriptions);
    expect(fresh.checked).toBe(true);
    control.checked = false;
    control.onchange();
    expect(ui.memory.get(densityKey)).toBe("true");
    ui.memory.set(densityKey, "malformed");
    changed("other");
    changed(densityKey, {});
    expect(fresh.checked).toBe(true);
    changed(densityKey);
    expect(fresh.checked).toBe(false);
    for (const deletion of [densityKey, null]) {
      ui.memory.set(densityKey, "true");
      changed(densityKey);
      expect(fresh.checked).toBe(true);
      ui.memory.delete(densityKey);
      changed(deletion);
      expect(fresh.checked).toBe(false);
    }
    expect(offline).toHaveBeenCalledTimes(2);
  } finally {
    db.close();
  }
});

it("keeps the latest choice on remount when writing fails over an older valid preference", async () => {
  const ui = densitySettings();
  const db = await openStore("denied-density", () => {});
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Offline")));
  ui.memory.set(densityKey, "true");
  try {
    await mountSession(db);
    const control = ui.density();
    expect(control.checked).toBe(true);
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw Error("Storage denied");
    });
    control.checked = false;
    control.onchange();
    expect(ui.memory.get(densityKey)).toBe("true");
    ui.change(sessionKey);
    await vi.waitFor(() => {
      expect(ui.density()).not.toBe(control);
    });
    expect(ui.density().checked).toBe(false);
    vi.restoreAllMocks();
    ui.density().onchange();
    expect(ui.memory.get(densityKey)).toBe("false");
  } finally {
    db.close();
  }
});

const quota = () => {
  throw Error("Quota exceeded");
};
const unavailable = "Browser session storage is unavailable.";

it("reopens the verified online library under quota with its exact saved identity", async () => {
  const ui = densitySettings();
  const db = await openStore("online-density-quota", () => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json(identity))),
  );
  try {
    await mountSession(db);
    const old = ui.density();
    const write = vi.spyOn(localStorage, "setItem").mockImplementation(quota);
    old.checked = true;
    old.onchange();
    ui.change(sessionKey);
    await vi.waitFor(() => {
      expect(ui.density()).not.toBe(old);
    });
    expect(ui.status.value).toContain(identity.account);
    expect(ui.density().checked).toBe(true);
    expect(write).toHaveBeenCalledExactlyOnceWith(densityKey, "true");
    expect(old.isConnected).toBe(false);
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});

it.each([
  "malformed",
  JSON.stringify({
    ...identity,
    account: "account:11111111-1111-4111-8111-111111111111",
  }),
  "null",
  JSON.stringify(identity, null, 2),
])(
  "closes the current view if a verified cache update fails over %s",
  async (oldCache) => {
    const ui = densitySettings();
    const db = await openStore("online-density-mismatch", () => {});
    const network = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(identity)),
    );
    vi.stubGlobal("fetch", network);
    try {
      await mountSession(db);
      const old = ui.density();
      ui.memory.set(cacheKey, oldCache);
      vi.spyOn(localStorage, "setItem").mockImplementation(quota);
      vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
        throw Error("Storage is read-only");
      });
      ui.change(sessionKey);
      await vi.waitFor(() => {
        expect(ui.status.value).toContain(unavailable);
      });
      expect(old.isConnected).toBe(false);
      expect(ui.density).toThrow();
      expect(ui.logout.hidden).toBe(true);
      expect(ui.form.hidden).toBe(false);
      expect(ui.memory.get(cacheKey)).toBe(oldCache);
      network.mockRejectedValue(new TypeError("Offline"));
      ui.change(sessionKey);
      await vi.waitFor(() => {
        expect(ui.status.value).toContain(unavailable);
      });
      expect(ui.density).toThrow();
      vi.restoreAllMocks();
      network.mockImplementation(() =>
        Promise.resolve(Response.json(identity)),
      );
      ui.change(sessionKey);
      await vi.waitFor(() => {
        expect(ui.density().disabled).toBe(false);
      });
      expect(ui.memory.get(cacheKey)).toBe(JSON.stringify(identity));
    } finally {
      vi.restoreAllMocks();
      db.close();
    }
  },
);

it.each(["before", "after"])(
  "retires the reader when grant access fails %s identity resolution",
  async (when) => {
    const ui = densitySettings();
    const db = await openStore("unreadable-reader-grant", () => {});
    const network = vi.fn<typeof fetch>(() =>
      Promise.resolve(Response.json(identity)),
    );
    vi.stubGlobal("fetch", network);
    try {
      await mountSession(db);
      const old = ui.density();
      const denyReads = () => {
        vi.spyOn(localStorage, "getItem").mockImplementation(() => {
          throw Error("Storage denied");
        });
      };
      if (when === "before") denyReads();
      else
        network.mockImplementationOnce(() => {
          denyReads();
          return Promise.resolve(Response.json(identity));
        });
      ui.change(sessionKey);
      await vi.waitFor(() => {
        expect(ui.status.value).toContain(unavailable);
      });
      expect(old.isConnected).toBe(false);
      expect(ui.density).toThrow();
      expect(ui.logout.hidden).toBe(true);
      expect(ui.form.hidden).toBe(false);
    } finally {
      vi.restoreAllMocks();
      db.close();
    }
  },
);

it("retires a previously usable offline identity when a signed-out response cannot update the cache", async () => {
  const ui = densitySettings();
  const db = await openStore("signed-out-under-quota", () => {});
  const network = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json(identity)),
  );
  vi.stubGlobal("fetch", network);
  try {
    await mountSession(db);
    const old = ui.density();
    network.mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.spyOn(localStorage, "setItem").mockImplementation(quota);
    ui.change(sessionKey);
    await vi.waitFor(() => {
      expect(ui.status.value).toContain(unavailable);
    });
    expect(ui.memory.has(cacheKey)).toBe(false);
    expect(ui.memory.has(sessionKey)).toBe(true);
    expect(old.isConnected).toBe(false);
    network.mockRejectedValue(new TypeError("Offline"));
    await mountSession(db);
    expect(ui.density).toThrow();
    expect(ui.logout.hidden).toBe(true);
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});
