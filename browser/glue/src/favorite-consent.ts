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

/** Sequence explicit consent while retiring the captured generation immediately.
 * @param source - Selected replica's durable enrollment store and independent revocations.
 * @param view - Guarded presentation callbacks for this reader.
 * @returns Consent change handler and its current transition boundary.
 */
export function favoriteConsent(source: Source, view: View) {
  let intent = 0;
  let transitions = 0;
  let writes = Promise.resolve();
  let pendingToken: string | null = null;
  const change = (wanted: boolean, token: string | null) => {
    if (!view.current()) return;
    const proposal = wanted ? crypto.randomUUID() : null;
    const retiring = wanted ? null : (token ?? pendingToken);
    const retired = retiring
      ? source.revocations.retire(retiring).then(
          () => true,
          () => false,
        )
      : undefined;
    pendingToken = proposal;
    const currentIntent = ++intent;
    ++transitions;
    view.begin(wanted);
    const current = () => view.current() && currentIntent === intent;
    writes = writes.then(async () => {
      try {
        if (retired && !(await retired))
          throw Error("Could not retire enrollment");
        if (proposal && current())
          await enroll(source, { view, token: proposal, current });
      } catch {
        if (current()) view.failed(wanted);
      } finally {
        --transitions;
      }
      if (current()) {
        pendingToken = null;
        await view.complete(wanted);
      }
    });
  };
  return {
    change,
    intent: () => intent,
    pending: () => transitions !== 0,
    settled: () => writes,
  };
}

/** Collect only confirmed stars for a still-current explicit opt-in.
 * @param source - Selected replica and its authoritative store.
 * @param request - Verified view, proposed generation and current consent fence.
 * @param request.view - View exposing confirmed local rows and completion notification.
 * @param request.token - Proposed enrollment captured at the consent action.
 * @param request.current - Fence for a superseded opt-in or retired reader.
 */
async function enroll(
  source: Source,
  request: { view: View; token: string; current: () => boolean },
) {
  const { view, token, current } = request;
  const starred = await starredFavorites(
    source.db,
    source.binding,
    view.rows(),
  );
  const guard = () => {
    if (!current()) throw Error("Favorites choice changed.");
  };
  guard();
  await source.store.enable(starred, guard, token);
  view.notify();
}
