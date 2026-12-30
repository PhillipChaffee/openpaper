import { confirmedScope, type Binding } from "./confirmed";
import { readingTime } from "./reading-time";
import { firstVisible, textGeometry } from "./reading-geometry";
import type { readingStyle } from "./reading-style";

const prefix = "openpaper:browser:position:1:";
const sizePreference = "openpaper:browser:large-type:1";
const saveDelay = 250;
const hexRadix = 16;
const hexDigits = 2;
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
 * Name a reading preference using the verified replica and exact plaintext revision.
 * @param binding - Confirmed local and remote replica identity.
 * @param item - Immutable article identity within that binding.
 * @param text - Verified plaintext, hashed once and never written to preferences.
 * @returns An isolated preference key, or undefined if hashing is unavailable.
 */
export async function positionKey(
  binding: Binding,
  item: string,
  text: string,
) {
  try {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(text),
    );
    const revision = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(hexRadix).padStart(hexDigits, "0"),
    ).join("");
    return (
      prefix + JSON.stringify([...confirmedScope(binding), item, revision])
    );
  } catch {
    return undefined;
  }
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

/**
 * Apply the device-local display preference before restoring a reading anchor.
 * @param body - Plaintext viewport whose type size can change.
 * @param button - Toggle with a stable accessible name.
 * @returns An action that changes the size and attempts to persist it.
 */
function textSize(body: HTMLElement, button: HTMLButtonElement) {
  let large = false;
  try {
    large = localStorage.getItem(sizePreference) === "true";
  } catch {
    // The toggle remains usable when its preference cannot be read.
  }
  const apply = () => {
    body.classList.toggle("large-type", large);
    button.setAttribute("aria-pressed", String(large));
  };
  apply();
  return () => {
    large = !large;
    apply();
    try {
      localStorage.setItem(sizePreference, String(large));
    } catch {
      // A blocked preference store cannot block the display change.
    }
  };
}

export type ReadingNavigation = {
  text: string;
  current: () => number;
  span: (start: number, end: number) => Range;
  seek: (start: number) => void;
};

type BindingPhase = "active" | "retiring" | "retired";

type BindNavigation = (
  navigation: ReadingNavigation,
  words: Uint32Array,
) => () => void;

type Readouts = {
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
 * @returns Scheduled and immediate writes, both deduplicated.
 */
function positionWriter(key: string | undefined, current: () => number) {
  let saved = current();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const persist = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const anchor = current();
    if (!key || saved === anchor) return;
    saved = anchor;
    try {
      localStorage.setItem(key, String(anchor));
    } catch {
      /* A blocked preference store cannot block reading. */
    }
  };
  const schedule = () => {
    timer ??= setTimeout(persist, saveDelay);
  };
  return { persist, schedule };
}

type PositionReadouts = Readouts & {
  key: string | undefined;
  print: MediaQueryList;
  phase: () => BindingPhase;
};

/** Allow a final scoped checkpoint during tool cleanup even after DOM removal.
 * @param body - Viewport that belongs to the original binding.
 * @param phase - Whether that binding can still accept a seek.
 * @returns Whether to accept an anchor from its navigation tools.
 */
function canSeek(body: HTMLElement, phase: BindingPhase) {
  return phase === "retiring" || (phase === "active" && body.isConnected);
}

/**
 * Track the scalar anchor across changes in scroll and line wrapping.
 * @param body - Dedicated article viewport.
 * @param node - Canonical text node in the viewport.
 * @param display - Saved anchor namespace and visual readout.
 * @param display.print - Live media query for the print layout.
 * @param display.key - Isolated preference namespace, if available.
 * @param display.indicator - Non-live reading progress text.
 * @param display.estimate - Non-live reading-time text.
 * @param display.words - Precomputed word-end scalar offsets for this body.
 * @param display.phase - Lifecycle of this revision-specific binding.
 * @returns Operations for recording, restoring and saving the visible position.
 */
function progress(body: HTMLElement, node: Text, display: PositionReadouts) {
  const { key, phase } = display;
  const geometry = textGeometry(node);
  let anchor = remembered(key, geometry.length);
  const writer = positionWriter(key, () => anchor);
  let top = 0;
  let width = 0;
  let height = 0;
  const layoutChanged = () =>
    body.clientWidth !== width || body.clientHeight !== height;
  const edge = () => body.getBoundingClientRect().top + body.clientTop;
  const visible = () =>
    body.scrollTop === 0 ? 0 : firstVisible(geometry, edge());
  const restore = () => {
    if (!body.isConnected || phase() === "retired") return;
    if (anchor) body.scrollTop += geometry.rect(anchor).top - edge();
    else body.scrollTop = 0;
    top = body.scrollTop;
    width = body.clientWidth;
    height = body.clientHeight;
    updateDisplay(body, display, visible());
  };
  const checkpoint = () => {
    if (!body.isConnected || phase() !== "active") return;
    if (layoutChanged()) {
      restore();
      return;
    }
    if (top === body.scrollTop) return;
    anchor = visible();
    top = body.scrollTop;
    updateDisplay(body, display, anchor);
    writer.schedule();
  };
  const flush = () => {
    checkpoint();
    writer.persist();
    return anchor;
  };
  const resized = () => {
    if (layoutChanged()) restore();
  };
  const navigation: ReadingNavigation = {
    text: node.data,
    current: flush,
    span: geometry.span,
    seek(start) {
      if (!canSeek(body, phase()) || start < 0 || start >= geometry.length)
        return;
      anchor = start;
      restore();
      writer.persist();
    },
  };
  restore();
  return { checkpoint, flush, resized, restore, navigation };
}

/** Subscribe to position events for one article until its binding retires.
 * @param body - Scroll viewport within the original reader.
 * @param tracking - Bound callbacks for this revision.
 * @param stop - Cleanup when the reader is removed.
 * @returns Cleanup for these listeners and observers.
 */
function observePosition(
  body: HTMLElement,
  tracking: ReturnType<typeof progress>,
  stop: () => void,
) {
  const { checkpoint, flush, resized } = tracking;
  const layout = new ResizeObserver(resized);
  const removal = new MutationObserver(() => {
    if (!body.isConnected) stop();
  });
  layout.observe(body);
  removal.observe(document.body, { childList: true, subtree: true });
  body.addEventListener("scroll", checkpoint);
  window.addEventListener("pagehide", flush);
  window.addEventListener("resize", resized);
  return () => {
    layout.disconnect();
    removal.disconnect();
    body.removeEventListener("scroll", checkpoint);
    window.removeEventListener("pagehide", flush);
    window.removeEventListener("resize", resized);
  };
}

/**
 * Observe a single article until Back, page exit or its scope's DOM removal.
 * @param body - Dedicated article scroll viewport containing one literal text node.
 * @param key - Revision-specific preference key when available.
 * @param controls - Current article's display controls.
 * @param controls.button - Device-local large-type toggle.
 * @param controls.indicator - Non-live reading progress text.
 * @param controls.estimate - Non-live reading-time text.
 * @param controls.words - Precomputed word ends from the exact confirmed body.
 * @param controls.style - Local typography choices, if provided.
 * @param controls.navigate - Bind tools to the active article's original coordinates.
 * @returns Cleanup that checkpoints the scoped article before or after detachment.
 */
export function bindReadingPosition(
  body: HTMLElement,
  key: string | undefined,
  controls: Readouts & {
    button: HTMLButtonElement;
    style?: ReturnType<typeof readingStyle>;
    navigate?: BindNavigation;
  },
) {
  const { button, indicator, estimate, words } = controls;
  let phase: BindingPhase = "active";
  const toggle = textSize(body, button);
  indicator.textContent = "Reading progress: No text";
  estimate.textContent = readingTime(words, 0);
  const tracking =
    body.firstChild instanceof Text
      ? progress(body, body.firstChild, {
          ...controls,
          key,
          print: window.matchMedia("print"),
          phase: () => phase,
        })
      : undefined;
  const reflow = (change: () => void) => {
    if (!body.isConnected || phase !== "active") return;
    tracking?.flush();
    change();
    tracking?.restore();
  };
  button.onclick = () => {
    reflow(toggle);
  };
  const stopStyle = controls.style?.bind(reflow);
  const stopControls = () => {
    phase = "retired";
    button.onclick = null;
    stopStyle?.();
  };
  if (!tracking) return stopControls;
  const stopNavigation = controls.navigate?.(tracking.navigation, words);
  const stop = () => {
    if (phase !== "active") return;
    tracking.flush();
    phase = "retiring";
    try {
      stopNavigation?.();
    } finally {
      stopControls();
      stopWatching();
    }
  };
  const stopWatching = observePosition(body, tracking, stop);
  return stop;
}
