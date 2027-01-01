import {
  matchingHit,
  focusPassage,
  type PassageKey,
} from "./notes-shelf-elements";

type Viewport = { x: number; y: number };
export type PassagePlace = PassageKey & Viewport;
const centerFraction = 0.5;

/** Capture only the passage identity and the viewport at activation.
 * @param key - Exact verified article and highlight.
 * @returns A bookmark independent of result nodes and annotation text.
 */
export function passagePlace(key: PassageKey): PassagePlace {
  const { item, generation, digest } = key.ref;
  return {
    ref: { item, generation, digest },
    id: key.id,
    x: window.scrollX,
    y: window.scrollY,
  };
}

/** Hold keyboard focus on the live search status while the old page is absent.
 * @param status - Connected, persistent status for this visit to Notes.
 * @returns Methods to park, abandon or consume a single pending return.
 */
export function passageReturn(status: HTMLElement) {
  let pending: { place: PassagePlace; waiting: Viewport } | undefined;
  const cancel = () => {
    pending = undefined;
  };
  status.onblur = cancel;
  return {
    cancel,
    wait(place: PassagePlace) {
      status.focus({ preventScroll: true });
      // Reading the viewport after removing results accounts for height clamping.
      pending = { place, waiting: { x: window.scrollX, y: window.scrollY } };
    },
    take() {
      const saved = pending;
      cancel();
      if (
        saved &&
        document.activeElement === status &&
        saved.waiting.x === window.scrollX &&
        saved.waiting.y === window.scrollY
      )
        return saved.place;
      return undefined;
    },
  };
}

/** Restore the original viewport, moving farther only for an obscured opener.
 * @param hits - Newly verified actions in the current page.
 * @param fallback - Connected search field to use when the result is gone.
 * @param place - Coordinates captured before entering the reader or refreshing.
 */
export function restorePassage(
  hits: Parameters<typeof matchingHit>[0],
  fallback: HTMLElement,
  place: PassagePlace,
) {
  const button = matchingHit(hits, place);
  if (!button) {
    focusPassage(fallback);
    return;
  }
  button.focus({ preventScroll: true });
  window.scrollTo(place.x, place.y);
  const { left, right, top, bottom } = button.getBoundingClientRect();
  const x = (left + right) * centerFraction;
  if (
    document.elementFromPoint(x, top + 1) !== button ||
    document.elementFromPoint(x, bottom - 1) !== button
  )
    button.scrollIntoView({ block: "nearest", inline: "nearest" });
}
