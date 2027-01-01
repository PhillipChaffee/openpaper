import { confirmedScope, type Binding } from "./confirmed";
import type { ArticleSummary } from "./resources";

export const completedPercent = 100;

/** Mirror one local scalar and retain changes when storage is blocked.
 * @param key - Exact namespace for this device-local value.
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

const densityKey = "openpaper:browser:condensed-list:1";
const densitySelector = "#condensed-list";
let density: ReturnType<typeof scalar> | undefined;

/** Bind a fresh Library settings checkbox to this browser's presentation choice.
 * @param view - Session library containing the newly installed controls.
 */
export function mountListDensity(view: HTMLElement) {
  const control = view.querySelector<HTMLInputElement>(densitySelector);
  if (!control) return;
  const state = (density ??= scalar(densityKey));
  control.checked = state.latest() === "true";
  control.disabled = false;
  control.onchange = () => {
    if (control.isConnected) state.set(String(control.checked));
  };
}

/** Update the currently mounted checkbox after a sibling tab edits local storage.
 * @param view - Session library that owns the current settings.
 * @param event - Browser notification for an individual key or a storage clear.
 */
export function syncListDensity(view: HTMLElement, event: StorageEvent) {
  if (!density || (event.key !== null && event.key !== densityKey)) return;
  try {
    if (event.storageArea !== localStorage) return;
  } catch {
    return;
  }
  density.reload();
  const control = view.querySelector<HTMLInputElement>(densitySelector);
  if (control) control.checked = density.value === "true";
}

/** Interpret a recorded percentage only when storage has a canonical number.
 * @param raw - Locally stored reading progress value.
 * @returns Verified percentage or absent progress.
 */
function localProgress(raw: string | null) {
  const value = Number(raw);
  return String(value) === raw &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= completedPercent
    ? value
    : undefined;
}

/** Keep favorites and last observed reading progress independent of delivery.
 * @param binding - Selected local account and library replica.
 * @param article - Verified identity and generation from its checkpoint.
 * @param choose - Record an explicit toggle in the selected replica when enrolled.
 * @returns Mutable preferences owned by this row and its reader.
 */
export function folioPreferences(
  binding: Binding,
  article: Pick<ArticleSummary, "id" | "generation">,
  choose?: (favorite: boolean) => void,
) {
  const scope = JSON.stringify([
    ...confirmedScope(binding),
    article.id,
    article.generation,
  ]);
  const favorite = scalar("openpaper:folio:favorite:1:" + scope);
  const position = scalar("openpaper:folio:progress:1:" + scope);
  const complete = scalar("openpaper:folio:complete:1:" + scope);
  let synchronized = false;
  return {
    favoriteReady: true,
    // Local-only rows can be counted immediately. Enrolled readers first check the durable store.
    favoriteCountKnown: true,
    get favoriteName() {
      return synchronized ? "Favorite" : "Favorite on this device";
    },
    setSynchronized(value: boolean | null, enrolled: boolean, ready = true) {
      synchronized = enrolled;
      this.favoriteReady = ready;
      if (value !== null) favorite.set(String(value));
    },
    get favorite() {
      return favorite.value === "true";
    },
    get progress() {
      if (complete.value === "true") return completedPercent;
      return localProgress(position.value);
    },
    reload(key: string | null) {
      const fields = synchronized
        ? [position, complete]
        : [favorite, position, complete];
      const changed = fields.filter(
        (field) => key === null || field.key === key,
      );
      for (const field of changed) field.reload();
      return changed.length > 0;
    },
    toggle() {
      const latest = synchronized ? favorite.value : favorite.latest();
      const next = latest !== "true";
      favorite.set(String(next));
      choose?.(next);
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
