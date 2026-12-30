import type { Binding } from "./confirmed";
import type { favoriteStore } from "./favorite-store";
import type { favoriteRevocations } from "./favorite-revocations";
import { starredFavorites, type FavoriteRow } from "./favorite-local";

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
type Attempt = {
  token: string;
  revoked: boolean;
  retirement?: Promise<boolean> | undefined;
};

/** Sequence explicit consent while retiring the captured generation immediately.
 * @param source - Selected replica's durable enrollment store and independent revocations.
 * @param view - Guarded presentation callbacks for this reader.
 * @returns Consent change handler and its current transition boundary.
 */
export function favoriteConsent(source: Source, view: View) {
  let intent = 0;
  let transitions = 0;
  let writes = Promise.resolve();
  let pending: Attempt | null = null;
  const retire = (token: string) =>
    source.revocations.retire(token).then(
      () => true,
      () => false,
    );
  const change = (wanted: boolean, token: string | null) => {
    if (!view.current()) return;
    const prior = pending;
    const attempt: Attempt | null = wanted
      ? { token: crypto.randomUUID(), revoked: false }
      : null;
    const retiring = wanted ? null : (token ?? prior?.token);
    const retired = retiring ? retire(retiring) : undefined;
    if (!wanted && prior) {
      prior.revoked = true;
      prior.retirement = retired;
    }
    pending = attempt;
    const currentIntent = ++intent;
    ++transitions;
    view.begin(wanted);
    const current = () => view.current() && currentIntent === intent;
    writes = writes.then(async () => {
      try {
        const retirement = !wanted && prior ? prior.retirement : retired;
        if (retirement && !(await retirement))
          throw Error("Could not retire enrollment");
        if (attempt && current())
          await enroll(source, {
            view,
            token: attempt.token,
            current,
            selected: acceptEnrollment(attempt, retire),
          });
      } catch {
        if (current()) view.failed(wanted);
      } finally {
        --transitions;
      }
      if (current()) {
        await view.complete(wanted);
      }
    });
  };
  return {
    change,
    intent: () => intent,
    pending: () => transitions !== 0,
    adopted: () => {
      pending = null;
    },
    settled: () => writes,
  };
}

/** Capture the chosen generation even if consent was reversed while enable was completing.
 * @param attempt - Owning opt-in and any exact retirement already requested.
 * @param retire - Independent retirement operation for a known generation.
 * @returns Callback for the durable store's selected token.
 */
function acceptEnrollment(
  attempt: Attempt,
  retire: (token: string) => Promise<boolean>,
) {
  return (actual: string) => {
    if (actual === attempt.token) return;
    attempt.token = actual;
    if (attempt.revoked) attempt.retirement = retire(actual);
  };
}

/** Collect only confirmed stars for a still-current explicit opt-in.
 * @param source - Selected replica and its authoritative store.
 * @param request - Verified view, proposed generation and current consent fence.
 * @param request.view - View exposing confirmed local rows and completion notification.
 * @param request.token - Proposed enrollment captured at the consent action.
 * @param request.current - Fence for a superseded opt-in or retired reader.
 * @param request.selected - Capture the exact selected generation before adoption readback.
 */
async function enroll(
  source: Source,
  request: {
    view: View;
    token: string;
    current: () => boolean;
    selected: (token: string) => void;
  },
) {
  const { view, token, current, selected } = request;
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
