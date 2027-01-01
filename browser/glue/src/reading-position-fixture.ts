import { vi } from "vitest";
import {
  bindReadingPosition,
  type PositionConnector,
  type ReadingNavigation,
} from "./reading-position";
import type { readingStyle } from "./reading-style";

export const sizeKey = "openpaper:browser:large-type:1";
const lines = 30;
const normalGlyph = 10;
const largeGlyph = 20;
const glyphWidths: Record<string, number> = {
  small: 8,
  standard: normalGlyph,
  larger: 15,
  large: largeGlyph,
  "extra-large": 22,
};
const measuredWords = 10;
const firstWordEnd = 3;
const wordStride = 4;
const wordEnds = Uint32Array.from(
  { length: measuredWords },
  (_, index) => firstWordEnd + index * wordStride,
);

/**
 * Supply explicit reflow and removal notifications to the bound reader.
 * @returns Callbacks and disconnect probe for lifecycle assertions.
 */
export function observers() {
  const disconnect = vi.fn();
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
  return { disconnect, callbacks };
}

export class Plaintext {
  constructor(public data = "😀e\u0301\n".repeat(lines)) {}
  get length() {
    return this.data.length;
  }
}

class ScrollPane extends EventTarget {
  get large() {
    return this.glyphSize >= largeGlyph;
  }
  setAttribute = vi.fn((name: string, value: string) => {
    if (name === "data-reading-size")
      this.glyphSize = glyphWidths[value] ?? normalGlyph;
  });
  glyphSize = normalGlyph;
  private top = 0;
  clampScroll = false;
  scrollExtentAdjustment = 0;
  get scrollTop() {
    return this.top;
  }
  set scrollTop(value: number) {
    this.top = this.clampScroll
      ? Math.max(
          0,
          Math.min(
            value,
            this.scrollHeight - this.clientHeight + this.scrollExtentAdjustment,
          ),
        )
      : value;
  }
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
type Style = ReturnType<typeof readingStyle>;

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
      const glyph = body.glyphSize;
      const line = Math.floor(scalar / (body.clientWidth / glyph));
      const top = line * glyph - body.scrollTop;
      return { top, bottom: top + glyph };
    },
  };
  return range;
}

/** Observe only scalar movements and the retirement of the bound reader.
 * @returns The connector and its captured callbacks and operations.
 */
export function movementSubscriber() {
  const move = vi.fn<(offset: number) => void>();
  const stop = vi.fn();
  let controls!: Parameters<PositionConnector>[0];
  const connect = vi.fn<PositionConnector>((source) => {
    controls = source;
    return { move, stop };
  });
  return { connect, move, stop, controls: () => controls };
}

/**
 * Model wrapped glyph geometry and observable preference storage without a browser.
 * @param value - Initially stored scalar offset.
 * @param size - Initially stored display setting.
 * @param text - Optional canonical passage for another reading control.
 * @returns Scroll viewport and lifecycle probes.
 */
export function viewport(
  value: string | null,
  size: string | null = null,
  text?: string,
) {
  const node = new Plaintext(text);
  const button = {
    isConnected: true,
    setAttribute: vi.fn(),
    onclick: null as (() => void) | null,
  };
  const body = new ScrollPane(node);
  const range = mockRange(body, node);
  const readouts = {
    indicator: { textContent: "" } as HTMLElement,
    estimate: { textContent: "" } as HTMLElement,
    meter: { value: 0 } as HTMLProgressElement,
    onProgress: vi.fn(),
  };
  const media = Object.assign(new EventTarget(), { matches: false });
  const window = Object.assign(new EventTarget(), { matchMedia: () => media });
  const read = vi.fn((key: string) => (key === sizeKey ? size : value));
  const write = vi.fn();
  vi.stubGlobal("window", window);
  vi.stubGlobal("Text", Plaintext);
  vi.stubGlobal("document", { createRange: () => range, body });
  vi.stubGlobal("localStorage", { getItem: read, setItem: write });
  const { disconnect, callbacks } = observers();
  const subscription: { connect?: PositionConnector; initial?: number } = {};
  const bind = (
    key?: string,
    style?: Style,
    navigate?: (source: ReadingNavigation) => () => void,
  ) =>
    bindReadingPosition(body as unknown as HTMLElement, key, {
      button: button as unknown as HTMLButtonElement,
      ...readouts,
      words: wordEnds,
      ...(style ? { style } : {}),
      ...(navigate ? { navigate } : {}),
      ...subscription,
    });
  return {
    body,
    button,
    ...readouts,
    read,
    write,
    range,
    disconnect,
    window,
    callbacks,
    bind,
    subscription,
    scroll(top: number) {
      body.scrollTop = top;
      body.dispatchEvent(new Event("scroll"));
    },
  };
}
