import { afterEach, expect, it, vi } from "vitest";
import {
  bindReadingPosition,
  type ReadingNavigation,
} from "./reading-position";
import { observers } from "./reading-position-fixture";

const sizeKey = "openpaper:browser:large-type:1";

const pressed = "aria-pressed";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

class Plaintext {
  data = "😀e\u0301\n".repeat(30);
  length = this.data.length;
}

class ScrollPane extends EventTarget {
  large = false;
  classList = {
    toggle: vi.fn((_name: string, value: boolean) => {
      this.large = value;
    }),
  };
  scrollTop = 0;
  scrollHeight = 120;
  clientWidth = 100;
  clientHeight = 20;
  clientTop = 0;
  getBoundingClientRect = () => ({ top: 0 });
  isConnected = true;
  constructor(public firstChild: Plaintext | null) {
    super();
  }
}
type Style = NonNullable<Parameters<typeof bindReadingPosition>[2]["style"]>;

/** Compute line geometry in terms of the original Unicode scalars.
 * @param body - Synthetic scrolling viewport.
 * @param node - Text with surrogate pairs and combining marks.
 * @returns Range probes in browser UTF-16 units.
 */
function mockRange(body: ScrollPane, node: Plaintext) {
  let start = 0;
  const range = {
    setStart: (_node: Plaintext, offset: number) => {
      start = offset;
    },
    setEnd: vi.fn(),
    getBoundingClientRect: () => {
      const scalar = Array.from(node.data.slice(0, start)).length;
      const glyph = body.large ? 20 : 10;
      const line = Math.floor(scalar / (body.clientWidth / glyph));
      const top = line * glyph - body.scrollTop;
      return { top, bottom: top + glyph };
    },
  };
  return range;
}

/**
 * Model wrapped glyph geometry and observable preference storage without a browser.
 * @param value - Initially stored scalar offset.
 * @param size - Initially stored display setting.
 * @returns Scroll viewport and lifecycle probes.
 */
function viewport(value: string | null, size: string | null = null) {
  const node = new Plaintext();
  const button = {
    setAttribute: vi.fn(),
    onclick: null as (() => void) | null,
  };
  const body = new ScrollPane(node);
  const indicator = { textContent: "" };
  const estimate = { textContent: "" };
  const range = mockRange(body, node);
  const onProgress = vi.fn();
  const media = { matches: false };
  const window = Object.assign(new EventTarget(), { matchMedia: () => media });
  const read = vi.fn((key: string) => (key === sizeKey ? size : value));
  const write = vi.fn();
  vi.stubGlobal("window", window);
  vi.stubGlobal("Text", Plaintext);
  vi.stubGlobal("document", { createRange: () => range, body });
  vi.stubGlobal("localStorage", { getItem: read, setItem: write });
  const { disconnect, callbacks } = observers();
  const bind = (
    key?: string,
    style?: Style,
    navigate?: (source: ReadingNavigation) => () => void,
  ) =>
    bindReadingPosition(body as unknown as HTMLElement, key, {
      button: button as unknown as HTMLButtonElement,
      indicator: indicator as HTMLElement,
      estimate: estimate as HTMLElement,
      onProgress,
      words: Uint32Array.of(3, 7, 11, 15, 19, 23, 27, 31, 35, 39),
      ...(style ? { style } : {}),
      ...(navigate ? { navigate } : {}),
    });
  const scroll = (top: number) => {
    body.scrollTop = top;
    body.dispatchEvent(new Event("scroll"));
  };
  return {
    body,
    onProgress,
    button,
    indicator,
    estimate,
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

it("reports current scroll progress without persisting any extra preference", () => {
  vi.useFakeTimers();
  const view = viewport(null);
  const stop = view.bind();
  expect(view.indicator.textContent).toBe("Reading progress: 0%");
  expect(view.estimate.textContent).toContain("under 1 min");
  view.scroll(50);
  expect(view.onProgress).toHaveBeenLastCalledWith(50);
  expect(view.indicator.textContent).toBe("Reading progress: 50%");
  expect(view.estimate.textContent).toContain("0 min");
  view.scroll(99.5);
  expect(view.indicator.textContent).toBe("Reading progress: 100%");
  view.scroll(-1);
  expect(view.indicator.textContent).toBe("Reading progress: 0%");
  expect(view.estimate.textContent).toContain("under 1 min");
  view.scroll(0);
  stop();
  expect(view.write).not.toHaveBeenCalled();
});

it("reports fully visible short articles and explicitly identifies empty articles", () => {
  const view = viewport(null);
  view.body.scrollHeight = view.body.clientHeight;
  view.bind()();
  expect(view.indicator.textContent).toBe("Reading progress: 100%");
  expect(view.onProgress).toHaveBeenCalledExactlyOnceWith(100);
  view.body.firstChild = null;
  view.bind()();
  expect(view.onProgress).toHaveBeenCalledOnce();
  expect(view.indicator.textContent).toBe("Reading progress: No text");
});

it("records progress only once the article has a measurable screen viewport", () => {
  const view = viewport(null);
  view.body.scrollHeight = view.body.clientHeight = 0;
  view.bind();
  expect(view.onProgress).not.toHaveBeenCalled();
  view.window.matchMedia().matches = true;
  view.body.scrollHeight = view.body.clientHeight = 120;
  view.callbacks[0]?.();
  expect(view.onProgress).not.toHaveBeenCalled();
  view.window.matchMedia().matches = false;
  view.body.clientHeight = 20;
  view.callbacks[0]?.();
  expect(view.onProgress).toHaveBeenCalledExactlyOnceWith(0);
});

it("restores scalar anchors across reflow, batches writes and removes detached listeners", () => {
  vi.useFakeTimers();
  const view = viewport("20");
  const close = view.bind("key");
  expect(view.body.scrollTop).toBe(20);
  expect(view.range.setEnd).toHaveBeenCalledWith(view.body.firstChild, 27);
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
  view.button.onclick?.();
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(pressed, "true");
  view.scroll(30);
  view.body.isConnected = false;
  view.callbacks[3]?.();
  expect(view.write).toHaveBeenCalledWith("key", "5");
  expect(view.disconnect).toHaveBeenCalledTimes(4);
});

it("handles missing, negative and out-of-range preferences and an empty article", () => {
  const view = viewport(null);
  view.body.firstChild = null;
  view.bind("key")();
  view.body.firstChild = new Plaintext();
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

it("restores the large-type setting before position and preserves the scalar when only glyph metrics change", () => {
  const view = viewport("20", "true");
  const stop = view.bind("key");
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(pressed, "true");
  expect(view.body.scrollTop).toBe(80);
  view.button.onclick?.();
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(pressed, "false");
  expect(view.body.scrollTop).toBe(20);
  expect(view.write).toHaveBeenLastCalledWith(sizeKey, "false");
  view.scroll(40);
  view.button.onclick?.();
  expect(view.body.scrollTop).toBe(160);
  expect(view.body.clientWidth).toBe(100);
  expect(view.body.clientHeight).toBe(20);
  expect(view.write).toHaveBeenCalledWith("key", "40");
  expect(view.write).toHaveBeenLastCalledWith(sizeKey, "true");
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(pressed, "true");
  stop();
  expect(view.button.onclick).toBeNull();
});

it("defaults a corrupt size preference and toggles the size of empty articles", () => {
  const view = viewport(null, "unknown");
  view.body.firstChild = null;
  const close = view.bind("key");
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(pressed, "false");
  view.button.onclick?.();
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(pressed, "true");
  expect(view.write).toHaveBeenLastCalledWith(sizeKey, "true");
  view.body.isConnected = false;
  view.button.onclick?.();
  expect(view.write).toHaveBeenCalledTimes(1);
  close();
  expect(view.button.onclick).toBeNull();
});

it("restores the anchor through a typography reflow and unbinds its controls", () => {
  const view = viewport("20");
  const cleanup = vi.fn();
  let reflow!: (change: () => void) => void;
  const close = view.bind("key", {
    panel: {} as HTMLDetailsElement,
    bind: (change) => {
      reflow = change;
      return cleanup;
    },
  });
  view.scroll(40);
  reflow(() => {
    view.body.clientWidth = 50;
  });
  expect(view.body.scrollTop).toBe(80);
  expect(view.write).toHaveBeenCalledWith("key", "40");
  close();
  expect(cleanup).toHaveBeenCalledOnce();
  view.body.isConnected = false;
  const stale = vi.fn();
  reflow(stale);
  expect(stale).not.toHaveBeenCalled();
});

it("seeks by scalar offset, preserves exact ranges and retires navigation on exit", () => {
  const view = viewport("20");
  let nav!: ReadingNavigation;
  const unbind = vi.fn();
  const close = view.bind("key", undefined, (source) => {
    nav = source;
    return unbind;
  });
  expect([nav.text, nav.current()]).toEqual([view.body.firstChild?.data, 20]);
  nav.seek(41);
  expect([nav.current(), view.body.scrollTop]).toEqual([41, 40]);
  expect(view.write).toHaveBeenCalledWith("key", "41");
  expect(nav.span(1, 3)).toBe(view.range);
  expect(view.range.setEnd).toHaveBeenLastCalledWith(view.body.firstChild, 4);
  nav.seek(-1);
  nav.seek(nav.text.length);
  close();
  expect(unbind).toHaveBeenCalledOnce();
  view.body.isConnected = false;
  nav.seek(2);
  expect(view.write).toHaveBeenCalledOnce();
});
