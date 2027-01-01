import { readingTime } from "./reading-time";
import { firstVisible, textGeometry } from "./reading-geometry";

const saveDelay = 250;
const complete = 100;

/**
 * Report the fraction of the viewport's scrollable distance traversed. A fully
 * visible nonempty article is at 100%; a fractional final pixel also counts as
 * the end because browser scroll offsets can be fractional. This is display
 * progress, independent of the saved scalar anchor and library state.
 * @param body - Scroll viewport whose layout has been restored.
 * @param indicator - Plain-text readout without live announcements.
 * @returns Measured percentage of the available scroll distance.
 */
function showProgress(body: HTMLElement, indicator: HTMLElement) {
  const extent = body.scrollHeight - body.clientHeight;
  const percent =
    extent - body.scrollTop <= 1
      ? complete
      : Math.max(0, Math.floor((body.scrollTop / extent) * complete));
  const message = `Reading progress: ${String(percent)}%`;
  if (indicator.textContent !== message) indicator.textContent = message;
  return percent;
}

/**
 * Read a bounded Unicode scalar offset from the preference store.
 * @param key - Isolated preference namespace.
 * @param length - Scalar count in this exact revision.
 * @returns Previous anchor or the beginning of the text.
 */
function remembered(key: string | undefined, length: number) {
  if (!key) return 0;
  try {
    const value = localStorage.getItem(key);
    const offset = Number(value);
    if (
      value === String(offset) &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < length
    )
      return offset;
  } catch {
    // The plaintext remains available when preferences are blocked.
  }
  return 0;
}

export type ReadingNavigation = {
  text: string;
  current: () => number;
  span: (start: number, end: number) => Range;
  seek: (start: number) => void;
  advance?: (start: number) => void;
};

/** Observe persisted, intentional scalar movements in the active reader.
 * Reading the current anchor can flush a pending local movement. Resume returns
 * false for invalid targets or when that pending movement takes precedence.
 * Stop follows the final checkpoint, including any paced-reader cleanup.
 */
export type PositionConnector = (source: {
  length: number;
  current: () => number;
  resume: (offset: number) => boolean;
}) => {
  move: (offset: number) => void;
  stop: () => void;
  immediate?: () => boolean;
};

export type BindingPhase = "active" | "retiring" | "retired";

export type Readouts = {
  indicator: HTMLElement;
  estimate: HTMLElement;
  words: Uint32Array;
  onProgress?: ((percent: number) => void) | undefined;
};

/**
 * Update the non-live readouts together using the current viewport and passage.
 * @param body - Current scroll viewport.
 * @param display - Readouts and precomputed word-end offsets.
 * @param start - First visible scalar after scrolling or restoring layout.
 */
function updateDisplay(
  body: HTMLElement,
  display: Readouts & { print: MediaQueryList },
  start: number,
) {
  // Print expands the viewport to the full text, which would imply completion.
  if (body.clientHeight > 0 && !display.print.matches) {
    const percent = showProgress(body, display.indicator);
    display.onProgress?.(percent);
  }
  const time = readingTime(display.words, start);
  if (display.estimate.textContent !== time)
    display.estimate.textContent = time;
}

/** Save the latest scalar position once per scroll burst or explicit jump.
 * @param key - Exact article revision in this replica.
 * @param current - Current position, including any intervening reflow.
 * @param move - Notify the movement subscriber after an intentional change.
 * @returns Scheduled and immediate writes, both deduplicated.
 */
function positionWriter(
  key: string | undefined,
  current: () => number,
  move: (offset: number) => void,
) {
  let saved = current();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const persist = (intentional = true) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const anchor = current();
    if (!key || saved === anchor) return false;
    saved = anchor;
    try {
      localStorage.setItem(key, String(anchor));
    } catch {
      /* A blocked preference store cannot block reading. */
    }
    if (intentional) move(anchor);
    return true;
  };
  const schedule = () => {
    timer ??= setTimeout(persist, saveDelay);
  };
  return { persist, schedule };
}

type PositionReadouts = Readouts & {
  initial?: number;
  key: string | undefined;
  print: MediaQueryList;
  phase: () => BindingPhase;
  connect?: PositionConnector;
};

/** Allow a final scoped checkpoint during tool cleanup even after DOM removal.
 * @param body - Viewport that belongs to the original binding.
 * @param phase - Whether that binding can still accept a seek.
 * @returns Whether to accept an anchor from its navigation tools.
 */
function canSeek(body: HTMLElement, phase: BindingPhase) {
  return phase === "retiring" || (phase === "active" && body.isConnected);
}

/** Maintain one exact plaintext anchor across scrolling, reflow and retirement. */
export class PositionTracking {
  private readonly body: HTMLElement;
  private readonly display: PositionReadouts;
  private readonly geometry: ReturnType<typeof textGeometry>;
  private readonly writer: ReturnType<typeof positionWriter>;
  private anchor: number;
  private top = 0;
  private width = 0;
  private height = 0;
  private contentHeight = 0;
  private movementDuringLayout = false;
  private printed = false;
  private printing = false;
  private subscription: ReturnType<PositionConnector> | undefined;
  readonly navigation: ReadingNavigation;

  constructor(body: HTMLElement, node: Text, display: PositionReadouts) {
    this.body = body;
    this.display = display;
    this.geometry = textGeometry(node);
    this.anchor =
      display.initial ?? remembered(display.key, this.geometry.length);
    this.writer = positionWriter(
      display.key,
      () => this.anchor,
      (offset) => this.subscription?.move(offset),
    );
    this.navigation = {
      text: node.data,
      current: this.flush,
      span: this.geometry.span,
      seek: this.seek,
    };
    this.restore();
    if (this.canConnect())
      this.subscription = display.connect?.({
        length: this.geometry.length,
        current: this.flush,
        resume: this.resume,
      });
    if (this.subscription) this.navigation.advance = this.advance;
  }

  stop() {
    const subscription = this.subscription;
    this.subscription = undefined;
    subscription?.stop();
  }

  private active() {
    return this.body.isConnected && this.display.phase() === "active";
  }

  private layoutChanged() {
    return (
      this.body.clientWidth !== this.width ||
      this.body.clientHeight !== this.height ||
      this.body.scrollHeight !== this.contentHeight
    );
  }

  private checkpointLayout() {
    const { scrollTop, scrollHeight, clientHeight } = this.body;
    const extent = Math.max(0, scrollHeight - clientHeight);
    const clamped = Math.max(0, Math.min(this.top, extent));
    // The measured extent uses integer pixels, while the native scroll offset
    // can be fractional even at the boundary.
    const roundedClamp =
      (this.top <= 0 || this.top >= extent - 1) &&
      Math.abs(scrollTop - clamped) <= 1;
    if (scrollTop === this.top || scrollTop === clamped || roundedClamp) {
      this.restore();
      return;
    }
    this.movementDuringLayout = true;
    this.recordScroll();
  }

  private edge() {
    return this.body.getBoundingClientRect().top + this.body.clientTop;
  }

  private visible() {
    return this.body.scrollTop === 0
      ? 0
      : firstVisible(this.geometry, this.edge());
  }

  private valid(start: number) {
    return (
      Number.isSafeInteger(start) && start >= 0 && start < this.geometry.length
    );
  }

  private available() {
    return (
      this.active() &&
      this.body.clientWidth > 0 &&
      this.body.clientHeight > 0 &&
      !this.inPrint()
    );
  }

  private inPrint() {
    return this.printing || this.display.print.matches;
  }

  private canConnect() {
    return !!this.display.key && this.geometry.length > 0 && this.available();
  }

  private captureLayout() {
    const { body } = this;
    this.top = body.scrollTop;
    this.width = body.clientWidth;
    this.height = body.clientHeight;
    this.contentHeight = body.scrollHeight;
  }

  private recordScroll() {
    this.anchor = this.visible();
    this.captureLayout();
    updateDisplay(this.body, this.display, this.anchor);
    if (this.subscription?.immediate?.()) this.writer.persist();
    else this.writer.schedule();
  }

  restore = () => {
    const { body, display } = this;
    if (!body.isConnected || display.phase() === "retired" || this.inPrint())
      return;
    if (this.anchor)
      body.scrollTop += this.geometry.rect(this.anchor).top - this.edge();
    else body.scrollTop = 0;
    this.captureLayout();
    updateDisplay(body, display, this.visible());
  };

  private screen() {
    if (this.inPrint()) {
      this.printed = true;
      return false;
    }
    if (this.printed) {
      this.printed = false;
      this.restore();
      return false;
    }
    return true;
  }

  checkpoint = () => {
    if (!this.active() || !this.screen()) return;
    if (this.layoutChanged()) {
      this.checkpointLayout();
      return;
    }
    if (this.top === this.body.scrollTop) return;
    this.movementDuringLayout = false;
    this.recordScroll();
  };

  flush = () => {
    this.checkpoint();
    this.writer.persist();
    return this.anchor;
  };

  resized = () => {
    if (this.active() && this.screen() && this.layoutChanged())
      this.checkpointLayout();
  };

  beforePrint = () => {
    if (!this.active()) return;
    this.checkpoint();
    this.printing = this.printed = true;
    this.writer.persist();
  };

  afterPrint = () => {
    this.printing = false;
    this.resized();
  };

  // Capture the word under the current consent. Playback aligns the viewport on pause.
  private advance = (start: number) => {
    if (!this.active() || !this.valid(start)) return;
    this.movementDuringLayout = false;
    this.anchor = start;
    this.writer.persist();
  };

  private seek = (start: number) => {
    if (!canSeek(this.body, this.display.phase()) || !this.valid(start)) return;
    this.movementDuringLayout = false;
    this.anchor = start;
    this.restore();
    this.writer.persist();
  };

  resume = (start: number) => {
    if (!this.available() || !this.valid(start)) return false;
    // A local movement already visible to the reader takes precedence over a late reply.
    const previous = this.anchor;
    this.checkpoint();
    const movedDuringLayout = this.movementDuringLayout;
    this.movementDuringLayout = false;
    if (this.writer.persist() || movedDuringLayout || previous !== this.anchor)
      return false;
    this.anchor = start;
    this.writer.persist(false);
    this.restore();
    return true;
  };
}
