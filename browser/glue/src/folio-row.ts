import { label } from "./reading-controls";
import { readingDuration } from "./reading-time";
import type { ArticleSummary } from "./resources";
import { completedPercent, type FolioPreferences } from "./folio-preferences";

const ariaLabel = "aria-label";

/** Extract a display hostname without treating the captured value as navigation.
 * @param raw - Literal URL from the confirmed article.
 * @returns A web hostname, or an empty string for other source types.
 */
function sourceHost(raw: string | null) {
  try {
    const url = new URL(raw ?? "");
    return ["http:", "https:"].includes(url.protocol) ? url.hostname : "";
  } catch {
    return "";
  }
}

/** Create a source label for this row or its open article.
 * @param url - Literal source value, preserved separately in full.
 * @returns A hostname label when the source identifies a web host.
 */
export function folioSource(url: string | null) {
  const host = sourceHost(url);
  if (!host) return undefined;
  const source = label("small", host, "ltr");
  source.className = "folio-source";
  return source;
}

/** Show confirmed reading time and the last observed local percentage.
 * @param button - Existing row opener retaining its keyboard identity.
 * @param summary - Verified article metadata used for time and source.
 * @returns Painter for updates to local progress.
 */
export function folioRow(button: HTMLButtonElement, summary: ArticleSummary) {
  const source = folioSource(summary.url);
  if (source) button.append(source);
  const duration = label(
    "small",
    summary.wordCount ? readingDuration(summary.wordCount) : "",
  );
  duration.className = "folio-duration";
  duration.setAttribute(
    ariaLabel,
    "Estimated reading time: " + duration.textContent,
  );
  duration.hidden = !summary.wordCount;
  const progress = document.createElement("progress");
  progress.className = "folio-progress";
  progress.max = completedPercent;
  progress.setAttribute(ariaLabel, "Reading progress on this device");
  if (summary.excerpt) {
    const excerpt = label("span", summary.excerpt, "auto");
    excerpt.className = "folio-excerpt";
    excerpt.setAttribute("aria-hidden", "true");
    button.append(excerpt);
  }
  button.append(duration, progress);
  return (state: FolioPreferences) => {
    button.classList.toggle("folio-starred", state.favorite);
    progress.hidden = state.progress === undefined;
    progress.value = state.progress ?? 0;
  };
}

/** Offer a local favorite only while the confirmed reader selection is active.
 * @param state - Preferences for the generation that was opened.
 * @param active - Predicate guarding sign-out, navigation and replacement.
 * @returns A native toggle with a stable accessible name and pressed state.
 */
export function favoriteButton(state: FolioPreferences, active: () => boolean) {
  const button = label("button", "Favorite");
  button.type = "button";
  button.className = "folio-favorite";
  button.setAttribute(ariaLabel, "Favorite on this device");
  const paint = () => {
    button.setAttribute("aria-pressed", String(state.favorite));
  };
  paint();
  button.onclick = () => {
    if (!button.isConnected || !active()) return;
    state.toggle();
    paint();
  };
  return button;
}
