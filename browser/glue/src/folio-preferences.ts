import { confirmedScope, type Binding } from "./confirmed";
import type { ArticleSummary } from "./resources";

export const completedPercent = 100;

/** Mirror one local scalar and retain changes when storage is blocked.
 * @param key - Exact namespace for a confirmed generation.
 * @returns Read, write and external-change operations.
 */
function scalar(key: string) {
  let value: string | null = null;
  let dirty = false;
  const reload = () => {
    try {
      value = localStorage.getItem(key);
      dirty = false;
    } catch {
      /* Keep memory. */
    }
  };
  reload();
  return {
    key,
    reload,
    get value() {
      return value;
    },
    latest() {
      if (!dirty) reload();
      return value;
    },
    set(next: string) {
      value = next;
      try {
        localStorage.setItem(key, next);
        dirty = false;
      } catch {
        dirty = true;
      }
    },
  };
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
  const favorite = scalar("openpaper:folio:favorite:1:" + scope);
  const position = scalar("openpaper:folio:progress:1:" + scope);
  const complete = scalar("openpaper:folio:complete:1:" + scope);
  return {
    get favorite() {
      return favorite.value === "true";
    },
    get progress() {
      if (complete.value === "true") return completedPercent;
      const raw = position.value;
      const value = Number(raw);
      return String(value) === raw &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= completedPercent
        ? value
        : undefined;
    },
    reload(key: string | null) {
      const changed = [favorite, position, complete].filter(
        (field) => key === null || field.key === key,
      );
      for (const field of changed) field.reload();
      return changed.length > 0;
    },
    toggle() {
      favorite.set(String(favorite.latest() !== "true"));
    },
    record(percent: number) {
      if (this.progress === percent || this.progress === completedPercent)
        return;
      if (percent === completedPercent) complete.set("true");
      else position.set(String(percent));
    },
  };
}
export type FolioPreferences = ReturnType<typeof folioPreferences>;
