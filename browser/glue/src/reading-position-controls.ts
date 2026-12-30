import { Positions, type Controls } from "./reading-position-reader";
import type { Selection } from "./reading-position-selection";

const subscriptions = new WeakMap<HTMLInputElement, () => void>();

/** Find the optional controls in the selected reader template.
 * @param root - Fragment or mounted library containing the independent settings.
 * @returns Paired controls when both are available.
 */
export function readingPositionControls(root: ParentNode) {
  const checkbox = root.querySelector<HTMLInputElement>(
    "#sync-reading-positions",
  );
  const status = root.querySelector<HTMLOutputElement>(
    "#reading-positions-status",
  );
  return checkbox && status ? { checkbox, status } : undefined;
}

/** Retire consent when a mounted session replaces the library region.
 * @param root - Selected library that is about to be removed.
 */
export function retireReadingPositions(root: ParentNode) {
  const controls = readingPositionControls(root);
  if (controls) stopReadingPositions(controls.checkbox, controls.status);
}

/** Retire the selection and remove its independent consent handler.
 * @param checkbox - Preference control owned by the library.
 * @param status - Its live status output.
 */
export function stopReadingPositions(
  checkbox: HTMLInputElement,
  status: HTMLOutputElement,
) {
  subscriptions.get(checkbox)?.();
  subscriptions.delete(checkbox);
  checkbox.checked = false;
  checkbox.disabled = true;
  status.value = "";
}

/** Mount reading position consent for an exact saved library and device.
 * @param db - Selected browser database.
 * @param controls - Independent preference and status presentation.
 * @param selection - Selected library and current session.
 * @returns Reader connection and triggers scoped to this selection.
 */
export function mountReadingPositions(
  db: IDBDatabase,
  controls: Controls,
  selection: Selection,
) {
  stopReadingPositions(controls.checkbox, controls.status);
  const controller = new Positions(db, controls, selection);
  subscriptions.set(controls.checkbox, () => {
    controller.stop();
  });
  controller.start();
  return controller;
}
