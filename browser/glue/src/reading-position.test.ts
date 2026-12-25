import { afterEach, expect, it, vi } from "vitest";
import { bindReadingPosition, positionKey } from "./reading-position";
import type { Binding } from "./confirmed";

const binding: Binding = {
  local: "local",
  remote: { server: "server", account: "account", library: "library" },
  epoch: "epoch",
  device: "device",
  incarnation: "incarnation",
  last_sequence: 0,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("isolates exact plaintext revisions, item identities and every confirmed scope component", async () => {
  const text = "😀 e\u0301 repeated\n😀 e\u0301 repeated";
  const key = await positionKey(binding, "item", text);
  expect(key).toMatch(/:[0-9]+:\[.*[a-f0-9]{64}"\]$/u);
  expect(key).not.toContain(text);
  expect(await positionKey(binding, "item", text)).toBe(key);
  const variants = [
    { ...binding, local: "other" },
    { ...binding, remote: { ...binding.remote, server: "other" } },
    { ...binding, remote: { ...binding.remote, account: "other" } },
    { ...binding, remote: { ...binding.remote, library: "other" } },
    { ...binding, epoch: "other" },
    { ...binding, device: "other" },
    { ...binding, incarnation: "other" },
  ];
  const keys = await Promise.all(
    variants.map((variant) => positionKey(variant, "item", text)),
  );
  expect(
    new Set([
      key,
      ...keys,
      await positionKey(binding, "other", text),
      await positionKey(binding, "item", text + "x"),
    ]).size,
  ).toBe(10);
  expect(
    await positionKey({ ...binding, last_sequence: 100 }, "item", text),
  ).toBe(key);
  vi.stubGlobal("crypto", undefined);
  expect(await positionKey(binding, "item", text)).toBeUndefined();
});

class Plaintext {
  data = "😀e\u0301\n".repeat(30);
  length = this.data.length;
}

/**
 * Model wrapped glyph geometry and observable preference storage without a browser.
 * @param value - Initially stored scalar offset.
 * @returns Scroll viewport and lifecycle probes.
 */
function viewport(value: string | null) {
  const node = new Plaintext();
  const body = Object.assign(new EventTarget(), {
    firstChild: node,
    scrollTop: 0,
    clientWidth: 100,
    clientHeight: 20,
    clientTop: 0,
    getBoundingClientRect: () => ({ top: 0 }),
    isConnected: true,
  });
  let start = 0;
  const range = {
    setStart: (_node: Plaintext, offset: number) => {
      start = offset;
    },
    setEnd: vi.fn(),
    getBoundingClientRect: () => {
      const scalar = Array.from(node.data.slice(0, start)).length;
      const line = Math.floor(scalar / (body.clientWidth / 10));
      const top = line * 10 - body.scrollTop;
      return { top, bottom: top + 10 };
    },
  };
  const window = new EventTarget();
  const read = vi.fn(() => value);
  const write = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal("window", window);
  vi.stubGlobal("Text", Plaintext);
  vi.stubGlobal("document", { createRange: () => range, body });
  vi.stubGlobal("localStorage", { getItem: read, setItem: write });
  const callbacks: (() => void)[] = [];
  class Observer {
    constructor(callback: () => void) {
      callbacks.push(callback);
    }
    observe = vi.fn();
    disconnect = disconnect;
  }
  vi.stubGlobal("MutationObserver", Observer);
  vi.stubGlobal("ResizeObserver", Observer);
  const bind = (key?: string) =>
    bindReadingPosition(body as unknown as HTMLElement, key);
  const scroll = (top: number) => {
    body.scrollTop = top;
    body.dispatchEvent(new Event("scroll"));
  };
  return {
    body,
    read,
    write,
    range,
    disconnect,
    window,
    callbacks,
    bind,
    scroll,
  };
}

it("restores scalar anchors across reflow, batches writes and removes detached listeners", () => {
  vi.useFakeTimers();
  const view = viewport("20");
  const close = view.bind("key");
  expect(view.body.scrollTop).toBe(20);
  expect(view.range.setEnd).toHaveBeenLastCalledWith(view.body.firstChild, 27);
  view.scroll(30);
  view.scroll(40);
  expect(view.write).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(view.write).toHaveBeenCalledExactlyOnceWith("key", "40");
  view.body.clientWidth = 50;
  view.callbacks[0]?.();
  expect(view.body.scrollTop).toBe(80);
  view.scroll(90);
  view.window.dispatchEvent(new Event("pagehide"));
  expect(view.write).toHaveBeenLastCalledWith("key", "45");
  view.scroll(0);
  close();
  expect(view.write).toHaveBeenLastCalledWith("key", "0");
  view.scroll(10);
  vi.runAllTimers();
  expect(view.write).toHaveBeenCalledTimes(3);
  expect(view.disconnect).toHaveBeenCalledTimes(2);
});

it("uses the beginning for malformed values and still reads when preferences are unavailable", () => {
  const view = viewport("NaN");
  const close = view.bind("key");
  expect(view.body.scrollTop).toBe(0);
  close();
  view.read.mockImplementation(() => {
    throw Error("blocked");
  });
  view.write.mockImplementation(() => {
    throw Error("blocked");
  });
  view.bind("key");
  view.scroll(30);
  view.body.isConnected = false;
  view.callbacks[3]?.();
  expect(view.write).toHaveBeenCalledWith("key", "30");
  expect(view.disconnect).toHaveBeenCalledTimes(4);
});

it("handles missing, negative and out-of-range preferences and an empty article", () => {
  const view = viewport(null);
  const empty = bindReadingPosition(
    { firstChild: null } as unknown as HTMLElement,
    "key",
  );
  empty();
  view.bind("key")();
  expect(view.body.scrollTop).toBe(0);
  view.read.mockReturnValue("-1");
  view.bind("key")();
  expect(view.body.scrollTop).toBe(0);
  view.read.mockReturnValue("2000");
  view.bind("key")();
  expect(view.body.scrollTop).toBe(0);
  view.read.mockReturnValue("1.5");
  view.bind("key")();
  expect(view.body.scrollTop).toBe(0);
  const close = view.bind();
  view.callbacks.at(-1)?.();
  view.callbacks.at(-2)?.();
  view.body.clientWidth = 50;
  view.scroll(40);
  expect(view.body.scrollTop).toBe(0);
  close();
  expect(view.write).not.toHaveBeenCalled();
});
