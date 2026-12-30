import type { Binding } from "./confirmed";
import { csrfFor, type SessionIdentity } from "./session";

export type Selection = {
  binding: Binding;
  identity: SessionIdentity;
  current: () => boolean;
  verified: boolean;
};

/** Pin the device grant and presentation lifetime for an optional local replica.
 * @param selection - Exact independently selected library.
 * @param control - Preference control owned by the selected view.
 * @param signal - Cancellation on session or library replacement.
 * @returns Synchronous ownership fence for journal and delivery operations.
 */
export function positionCurrent(
  selection: Selection,
  control: HTMLInputElement,
  signal: AbortSignal,
) {
  const grant = csrfFor(selection.identity);
  return () => {
    if (signal.aborted || !control.isConnected || !selection.current())
      return false;
    try {
      return !!grant && csrfFor(selection.identity) === grant;
    } catch {
      return false;
    }
  };
}
