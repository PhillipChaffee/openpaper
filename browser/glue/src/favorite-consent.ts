import type { Binding } from "./confirmed";
import type { favoriteStore } from "./favorite-store";
import type { favoriteRevocations } from "./favorite-revocations";
import { starredFavorites, type FavoriteRow } from "./favorite-local";
import { replicaConsent, type EnrollmentRequest } from "./replica-consent";

type Source = {
  db: IDBDatabase;
  binding: Binding;
  store: ReturnType<typeof favoriteStore>;
  revocations: ReturnType<typeof favoriteRevocations>;
};
type View = {
  current: () => boolean;
  rows: () => FavoriteRow[];
  begin: (wanted: boolean) => void;
  failed: (wanted: boolean) => void;
  complete: (wanted: boolean) => Promise<void>;
  notify: () => void;
};

/** Collect existing stars only on explicit Favorites enrollment.
 * @param source - Selected replica's durable enrollment store and independent revocations.
 * @param view - Guarded presentation callbacks for this reader.
 * @returns Consent change handler and its current transition boundary.
 */
export function favoriteConsent(source: Source, view: View) {
  return replicaConsent(
    (request) => enroll(source, view, request),
    source.revocations.retire,
    view,
  );
}

/** Collect only confirmed stars for a still-current explicit opt-in.
 * @param source - Selected replica and its authoritative store.
 * @param view - View exposing confirmed local rows and completion notification.
 * @param request - Proposed generation and current consent fence.
 * @param request.token - Proposed enrollment captured at the consent action.
 * @param request.current - Fence for a superseded opt-in or retired reader.
 * @param request.selected - Capture the exact selected generation before adoption readback.
 */
async function enroll(source: Source, view: View, request: EnrollmentRequest) {
  const { token, current, selected } = request;
  const starred = await starredFavorites(
    source.db,
    source.binding,
    view.rows(),
  );
  const guard = () => {
    if (!current()) throw Error("Favorites choice changed.");
  };
  guard();
  const actual = await source.store.enable(starred, guard, token, selected);
  selected(actual);
  view.notify();
}
