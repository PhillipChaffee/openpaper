import { confirmedScope, type Binding } from "./confirmed";
import { readingTime } from "./reading-time";
import {
  PositionTracking,
  type BindingPhase,
  type PositionConnector,
  type Readouts,
  type ReadingNavigation,
} from "./reading-tracking";
export type { PositionConnector, ReadingNavigation } from "./reading-tracking";
import type { readingStyle } from "./reading-style";

type BindNavigation = (
  navigation: ReadingNavigation,
  words: Uint32Array,
) => () => void;

const prefix = "openpaper:browser:position:1:";
const sizePreference = "openpaper:browser:large-type:1";
const hexRadix = 16;
const hexDigits = 2;

/**
 * Hash the exact plaintext revision and name its isolated reading preference.
 * @param binding - Confirmed local and remote replica identity.
 * @param item - Immutable article identity within that binding.
 * @param text - Verified plaintext, hashed once and never written to preferences.
 * @returns The local preference key and lowercase digest, or undefined if hashing is unavailable.
 */
export async function positionIdentity(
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
    return {
      key:
        prefix + JSON.stringify([...confirmedScope(binding), item, revision]),
      digest: revision,
    };
  } catch {
    return undefined;
  }
}

/** Name the existing device-local reading preference by exact revision.
 * @param binding - Confirmed local and remote replica identity.
 * @param item - Immutable article identity within that binding.
 * @param text - Verified plaintext, hashed once.
 * @returns The original preference key, or undefined without hashing.
 */
export async function positionKey(
  binding: Binding,
  item: string,
  text: string,
) {
  return (await positionIdentity(binding, item, text))?.key;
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

/** Subscribe to position events for one article until its binding retires.
 * @param body - Scroll viewport within the original reader.
 * @param tracking - Bound callbacks for this revision, including print transitions.
 * @param options - Cleanup and print media for the same reader.
 * @param options.stop - Cleanup when the reader is removed.
 * @param options.print - Live media query for this reading surface.
 * @returns Cleanup for these listeners and observers.
 */
function observePosition(
  body: HTMLElement,
  tracking: PositionTracking,
  options: { stop: () => void; print: MediaQueryList },
) {
  const { checkpoint, flush, resized, beforePrint, afterPrint } = tracking;
  const { stop, print } = options;
  const layout = new ResizeObserver(resized);
  const removal = new MutationObserver(() => {
    if (!body.isConnected) stop();
  });
  layout.observe(body);
  removal.observe(document.body, { childList: true, subtree: true });
  body.addEventListener("scroll", checkpoint);
  window.addEventListener("pagehide", flush);
  window.addEventListener("resize", resized);
  window.addEventListener("beforeprint", beforePrint);
  window.addEventListener("afterprint", afterPrint);
  print.addEventListener("change", resized);
  return () => {
    layout.disconnect();
    removal.disconnect();
    body.removeEventListener("scroll", checkpoint);
    window.removeEventListener("pagehide", flush);
    window.removeEventListener("resize", resized);
    window.removeEventListener("beforeprint", beforePrint);
    window.removeEventListener("afterprint", afterPrint);
    print.removeEventListener("change", resized);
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
 * @param controls.meter - Visual counterpart of the current viewport percentage, including temporary passages.
 * @param controls.onProgress - Report progress for the library card outside temporary inspections.
 * @param controls.initial - Verified highlight start in scalars, taking precedence over the local bookmark for this opening.
 * @param controls.connect - Optional subscriber for intentional scalar movement only.
 * @returns Cleanup that checkpoints the scoped article before or after detachment.
 */
export function bindReadingPosition(
  body: HTMLElement,
  key: string | undefined,
  controls: Readouts & {
    button: HTMLButtonElement;
    style?: ReturnType<typeof readingStyle>;
    navigate?: BindNavigation;
    initial?: number;
    connect?: PositionConnector;
  },
) {
  const { button, indicator, estimate, words } = controls;
  let phase: BindingPhase = "active";
  const print = window.matchMedia("print");
  const toggle = textSize(body, button);
  indicator.textContent = "Reading progress: No text";
  estimate.textContent = readingTime(words, 0);
  const tracking =
    body.firstChild instanceof Text
      ? new PositionTracking(body, body.firstChild, {
          ...controls,
          key,
          print,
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
    tracking.checkpoint();
    phase = "retiring";
    try {
      tracking.flush();
      stopNavigation?.();
    } finally {
      stopControls();
      stopWatching();
      tracking.stop();
    }
  };
  const stopWatching = observePosition(body, tracking, { stop, print });
  return stop;
}
