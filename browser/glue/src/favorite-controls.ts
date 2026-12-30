import { Favorites } from "./favorite-reader";
import type { Controls, Selection } from "./favorite-local";

const subscriptions = new WeakMap<HTMLInputElement, () => void>();

/** Retire the previous local selection and cancel its preference requests.
 * @param checkbox - Persistent preference control owned by the library.
 * @param status - Live status paired with the control.
 */
export function stopFavorites(
  checkbox: HTMLInputElement,
  status: HTMLOutputElement,
) {
  subscriptions.get(checkbox)?.();
  subscriptions.delete(checkbox);
  checkbox.checked = false;
  checkbox.disabled = true;
  status.value = "";
}

/** Mount independent favorites consent for an authenticated or cached replica.
 * @param db - Authoritative browser database.
 * @param controls - Explicit opt-in and its live status.
 * @param selection - Current device and account selection.
 * @returns Reader callbacks scoped to this saved library.
 */
export function mountFavorites(
  db: IDBDatabase,
  controls: Controls,
  selection: Selection,
) {
  stopFavorites(controls.checkbox, controls.status);
  const controller = new Favorites(db, controls, selection);
  subscriptions.set(controls.checkbox, () => {
    controller.stop();
  });
  controller.start();
  return controller;
}

export type FavoriteControls = Pick<
  Favorites,
  "current" | "present" | "choose" | "sync"
>;
