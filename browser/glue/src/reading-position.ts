import { confirmedScope, type Binding } from "./confirmed";
import { readingTime } from "./reading-time";
import type { readingStyle } from "./reading-style";

const prefix = "openpaper:browser:position:1:";
const sizePreference = "openpaper:browser:large-type:1";
const saveDelay = 250;
const hexRadix = 16;
const hexDigits = 2;
const halves = 2;
const complete = 100;

/**
 * Report the fraction of the viewport's scrollable distance traversed. A fully
 * visible nonempty article is at 100%; a fractional final pixel also counts as
 * the end because browser scroll offsets can be fractional. This is display
 * progress, independent of the saved scalar anchor and library state.
 * @param body - Scroll viewport whose layout has been restored.
 * @param indicator - Plain-text readout without live announcements.
 */
function showProgress(body: HTMLElement, indicator: HTMLElement) {
  const extent = body.scrollHeight - body.clientHeight;
  const percent =
    extent - body.scrollTop <= 1
      ? complete
      : Math.max(0, Math.floor((body.scrollTop / extent) * complete));
  const message = `Reading progress: ${String(percent)}%`;
  if (indicator.textContent !== message) indicator.textContent = message;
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

/**
 * Map logical Unicode scalar indexes to the UTF-16 offsets used by DOM ranges.
 * @param node - The single canonical plaintext text node.
 * @returns Scalar count and reusable character geometry lookup.
 */
function textGeometry(node: Text) {
  const offsets = new Uint32Array(node.length + 1);
  let length = 0;
  let units = 0;
  for (const scalar of node.data) {
    units += scalar.length;
    offsets[length + 1] = units;
    length++;
  }
  const range = document.createRange();
  return {
    length,
    rect(index: number) {
      range.setStart(node, offsets[index] ?? 0);
      range.setEnd(node, offsets[index + 1] ?? 0);
      return range.getBoundingClientRect();
    },
  };
}

/**
 * Find the first scalar on the visible top line with logarithmic range queries.
 * @param geometry - Cached logical character mapping for the revision.
 * @param edge - The top edge of the scrolling viewport.
 * @returns A logical scalar index, independent of repeated text and line widths.
 */
function firstVisible(geometry: ReturnType<typeof textGeometry>, edge: number) {
  let low = 0;
  let high = geometry.length - 1;
  while (low < high) {
    const middle = Math.floor((high + low) / halves);
    if (geometry.rect(middle).bottom <= edge) low = middle + 1;
    else high = middle;
  }
  return low;
}

type Readouts = {
  indicator: HTMLElement;
  estimate: HTMLElement;
  words: Uint32Array;
};

/**
 * Update the non-live readouts together using the current viewport and passage.
 * @param body - Current scroll viewport.
 * @param display - Readouts and precomputed word-end offsets.
 * @param start - First visible scalar after scrolling or restoring layout.
 */
function updateDisplay(body: HTMLElement, display: Readouts, start: number) {
  showProgress(body, display.indicator);
  const time = readingTime(display.words, start);
  if (display.estimate.textContent !== time)
    display.estimate.textContent = time;
}

/**
 * Track the scalar anchor across changes in scroll and line wrapping.
 * @param body - Dedicated article viewport.
 * @param node - Canonical text node in the viewport.
 * @param display - Saved anchor namespace and visual readout.
 * @param display.key - Isolated preference namespace, if available.
 * @param display.indicator - Non-live reading progress text.
 * @param display.estimate - Non-live reading-time text.
 * @param display.words - Precomputed word-end scalar offsets for this body.
 * @returns Operations for recording, restoring and saving the visible position.
 */
function progress(
  body: HTMLElement,
  node: Text,
  display: Readouts & { key: string | undefined },
) {
  const { key } = display;
  const geometry = textGeometry(node);
  let anchor = remembered(key, geometry.length);
  let saved = anchor;
  let top = 0;
  let width = 0;
  let height = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const layoutChanged = () =>
    body.clientWidth !== width || body.clientHeight !== height;
  const edge = () => body.getBoundingClientRect().top + body.clientTop;
  const visible = () =>
    body.scrollTop === 0 ? 0 : firstVisible(geometry, edge());
  const persist = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!key || saved === anchor) return;
    saved = anchor;
    try {
      localStorage.setItem(key, String(anchor));
    } catch {
      /* A blocked preference store cannot block reading. */
    }
  };
  const restore = () => {
    if (!body.isConnected) return;
    if (anchor) body.scrollTop += geometry.rect(anchor).top - edge();
    else body.scrollTop = 0;
    top = body.scrollTop;
    width = body.clientWidth;
    height = body.clientHeight;
    updateDisplay(body, display, visible());
  };
  const checkpoint = () => {
    if (!body.isConnected) return;
    if (layoutChanged()) {
      restore();
      return;
    }
    if (top === body.scrollTop) return;
    anchor = visible();
    top = body.scrollTop;
    updateDisplay(body, display, anchor);
    timer ??= setTimeout(persist, saveDelay);
  };
  const flush = () => {
    checkpoint();
    persist();
  };
  const resized = () => {
    if (layoutChanged()) restore();
  };
  restore();
  return { checkpoint, flush, resized, restore };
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
 * @returns Cleanup that checkpoints before Back detaches the viewport.
 */
export function bindReadingPosition(
  body: HTMLElement,
  key: string | undefined,
  controls: Readouts & {
    button: HTMLButtonElement;
    style?: ReturnType<typeof readingStyle>;
  },
) {
  const { button, indicator, estimate, words } = controls;
  const toggle = textSize(body, button);
  indicator.textContent = "Reading progress: No text";
  estimate.textContent = readingTime(words, 0);
  const tracking =
    body.firstChild instanceof Text
      ? progress(body, body.firstChild, { key, indicator, estimate, words })
      : undefined;
  const reflow = (change: () => void) => {
    if (!body.isConnected) return;
    tracking?.flush();
    change();
    tracking?.restore();
  };
  button.onclick = () => {
    reflow(toggle);
  };
  const stopStyle = controls.style?.bind(reflow);
  const stopControls = () => {
    button.onclick = null;
    stopStyle?.();
  };
  if (!tracking) return stopControls;
  const { checkpoint, flush, resized } = tracking;
  const layout = new ResizeObserver(resized);
  const removal = new MutationObserver(() => {
    if (!body.isConnected) stop();
  });
  const stop = () => {
    flush();
    stopControls();
    layout.disconnect();
    removal.disconnect();
    body.removeEventListener("scroll", checkpoint);
    window.removeEventListener("pagehide", flush);
    window.removeEventListener("resize", resized);
  };
  layout.observe(body);
  removal.observe(document.body, { childList: true, subtree: true });
  body.addEventListener("scroll", checkpoint);
  window.addEventListener("pagehide", flush);
  window.addEventListener("resize", resized);
  return stop;
}
