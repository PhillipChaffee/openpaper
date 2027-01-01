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
