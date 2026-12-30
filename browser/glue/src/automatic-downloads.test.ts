import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  mountAutomaticDownloads,
  stopAutomaticDownloads,
} from "./automatic-downloads";

const interval = 30_000;
const identity = {
  server: "server",
  account: "user",
  library: "library",
  device: "phone",
  epoch: "generation",
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Bind the browser events to a private in-memory preference store.
 * @returns Current selection, opt-in events, and controllable transport.
 */
function fixture() {
  const memory = new Map<string, string>();
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { hidden: false });
  const network = { onLine: true };
  const input = Object.assign(new EventTarget(), {
    disabled: true,
    checked: false,
    isConnected: true,
  });
  const control = input as unknown as HTMLInputElement;
  const run = vi
    .fn<(signal: AbortSignal) => Promise<boolean>>()
    .mockResolvedValue(true);
  const current = vi.fn(() => true);
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key),
  });
  const mount = (selection = identity) => {
    mountAutomaticDownloads(control, { identity: selection, current, run });
  };
  const stop = () => {
    stopAutomaticDownloads(control);
  };
  const change = (checked: boolean) => {
    input.checked = checked;
    input.dispatchEvent(new Event("change"));
  };
  const online = (value: boolean) => {
    network.onLine = value;
    window.dispatchEvent(new Event(value ? "online" : "offline"));
  };
  const hide = (hidden: boolean) => {
    document.hidden = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const storage = (key: string | null) =>
    window.dispatchEvent(Object.assign(new Event("storage"), { key }));
  return {
    control,
    input,
    run,
    current,
    mount,
    stop,
    change,
    online,
    hide,
    storage,
    memory,
  };
}

it("starts only with consent, waits after completion, and stops on disable", async () => {
  const ui = fixture();
  ui.mount();
  expect(ui.control.disabled).toBe(false);
  expect(ui.control.checked).toBe(false);
  await vi.advanceTimersByTimeAsync(interval);
  expect(ui.run).not.toHaveBeenCalled();
  ui.change(true);
  expect(ui.run).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(interval - 1);
  expect(ui.run).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(ui.run).toHaveBeenCalledTimes(2);
  ui.change(false);
  expect(ui.memory.size).toBe(0);
  await vi.advanceTimersByTimeAsync(interval);
  expect(ui.run).toHaveBeenCalledTimes(2);
  ui.stop();
  expect(ui.control.disabled).toBe(true);
  ui.change(true);
  ui.online(true);
  expect(ui.run).toHaveBeenCalledTimes(2);
});

it("persists only for the selected server, library, account, device and epoch", async () => {
  const ui = fixture();
  ui.mount();
  ui.change(true);
  const [key] = ui.memory.keys();
  if (!key) throw Error("Expected a remembered preference");
  ui.stop();
  for (const field of Object.keys(identity)) {
    ui.mount({ ...identity, [field]: "different" });
    expect(ui.control.checked).toBe(false);
    ui.stop();
  }
  ui.mount();
  expect(ui.control.checked).toBe(true);
  await vi.advanceTimersByTimeAsync(interval);
  expect(ui.run).toHaveBeenCalledTimes(3);
  ui.memory.delete(key);
  ui.storage("unrelated");
  expect(ui.control.checked).toBe(true);
  ui.storage(key);
  expect(ui.control.checked).toBe(false);
  ui.memory.set(key, "on");
  ui.storage(key);
  expect(ui.control.checked).toBe(true);
  ui.memory.clear();
  ui.storage(null);
  expect(ui.control.checked).toBe(false);
  ui.stop();
});

it("pauses offline and when hidden, then wakes only the current mounted selection", async () => {
  const ui = fixture();
  ui.mount();
  ui.hide(true);
  ui.change(true);
  await vi.advanceTimersByTimeAsync(interval);
  expect(ui.run).not.toHaveBeenCalled();
  ui.online(false);
  ui.hide(false);
  expect(ui.run).not.toHaveBeenCalled();
  ui.online(true);
  expect(ui.run).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  ui.online(false);
  await vi.advanceTimersByTimeAsync(interval);
  expect(ui.run).toHaveBeenCalledOnce();
  ui.online(true);
  ui.hide(true);
  await vi.advanceTimersByTimeAsync(interval);
  expect(ui.run).toHaveBeenCalledTimes(2);
  ui.hide(false);
  ui.current.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(interval);
  ui.online(true);
  expect(ui.run).toHaveBeenCalledTimes(3);
  ui.current.mockReturnValue(true);
  ui.input.isConnected = false;
  ui.hide(false);
  expect(ui.run).toHaveBeenCalledTimes(3);
  ui.stop();
});

it("cancels the old request on hide and waits for it to unwind before resuming", async () => {
  const ui = fixture();
  let release = () => {};
  ui.run.mockReturnValueOnce(
    new Promise<boolean>((resolve) => {
      release = () => {
        resolve(false);
      };
    }),
  );
  ui.mount();
  ui.change(true);
  ui.online(true);
  ui.hide(false);
  await vi.advanceTimersByTimeAsync(interval);
  expect(ui.run).toHaveBeenCalledOnce();
  const signal = ui.run.mock.calls[0]?.[0];
  expect(signal?.aborted).toBe(false);
  ui.hide(true);
  expect(signal?.aborted).toBe(true);
  ui.hide(false);
  expect(ui.run).toHaveBeenCalledOnce();
  release();
  await vi.advanceTimersByTimeAsync(1);
  expect(ui.run).toHaveBeenCalledTimes(2);
  ui.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("backs off failed checks, caps the wait and returns to normal after success", async () => {
  const ui = fixture();
  ui.run.mockRejectedValueOnce(Error("offline")).mockResolvedValue(false);
  ui.mount();
  ui.change(true);
  let count = 1;
  for (const wait of [60_000, 120_000, 240_000, 480_000, 480_000]) {
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(ui.run).toHaveBeenCalledTimes(count);
    await vi.advanceTimersByTimeAsync(1);
    count += 1;
    expect(ui.run).toHaveBeenCalledTimes(count);
  }
  ui.run.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(480_000 + interval);
  expect(ui.run).toHaveBeenCalledTimes(count + 2);
  ui.stop();
});

it("keeps the choice in the tab when preference storage is blocked", () => {
  const ui = fixture();
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw Error("unavailable");
    },
    setItem: () => {
      throw Error("unavailable");
    },
  });
  ui.mount();
  expect(ui.control.checked).toBe(false);
  ui.change(true);
  expect(ui.control.checked).toBe(true);
  expect(ui.run).toHaveBeenCalledOnce();
  ui.stop();
  expect(ui.run.mock.calls[0]?.[0].aborted).toBe(true);
});
