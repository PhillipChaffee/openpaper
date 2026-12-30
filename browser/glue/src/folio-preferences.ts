import { confirmedScope, type Binding } from "./confirmed";
import type { ArticleSummary } from "./resources";

export const completedPercent = 100;

/** Read an optional local display preference, including in restricted browsers.
 * @param key - Namespace scoped to the selected confirmed item generation.
 * @returns Raw preference value when storage is available.
 */
function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Save a display choice while leaving the current view usable on quota failure.
 * @param key - Namespace for this confirmed generation.
 * @param value - Scalar preference with no article content.
 */
function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Keep the choice in memory. */
  }
}

/** Keep favorites and last observed reading progress independent of delivery.
 * @param binding - Selected local account and library replica.
 * @param article - Verified identity and generation from its checkpoint.
 * @returns Mutable preferences owned by this row and its reader.
 */
export function folioPreferences(
  binding: Binding,
  article: Pick<ArticleSummary, "id" | "generation">,
) {
  const scope = JSON.stringify([
    ...confirmedScope(binding),
    article.id,
    article.generation,
  ]);
  const favoriteKey = "openpaper:folio:favorite:1:" + scope;
  const progressKey = "openpaper:folio:progress:1:" + scope;
  let favorite = read(favoriteKey) === "true";
  const raw = read(progressKey);
  const value = Number(raw);
  let progress =
    String(value) === raw &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= completedPercent
      ? value
      : undefined;
  return {
    get favorite() {
      return favorite;
    },
    get progress() {
      return progress;
    },
    toggle() {
      favorite = !favorite;
      write(favoriteKey, String(favorite));
    },
    record(percent: number) {
      if (progress === percent || progress === completedPercent) return;
      progress = percent;
      write(progressKey, String(percent));
    },
  };
}
export type FolioPreferences = ReturnType<typeof folioPreferences>;
