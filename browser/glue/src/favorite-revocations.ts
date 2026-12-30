import type { Binding } from "./confirmed";
import { replicaRevocations } from "./replica-revocations";
import type { favoriteStore, FavoriteRef } from "./favorite-store";

/** Retire a selected enrollment independently of the reader's presentation lifetime.
 * @param binding - Exact replica to scope explicit revocations.
 * @param store - Authoritative durable Favorites enrollment store.
 * @param notify - Wake sibling tabs after revocation is requested and committed.
 * @returns Immediate revocation fence and idempotent durable retirement.
 */
export function favoriteRevocations(
  binding: Binding,
  store: ReturnType<typeof favoriteStore>,
  notify: () => void,
) {
  const { marked, retire } = replicaRevocations(binding, "favorites", {
    revoke: store.revoke,
    notify,
  });
  return {
    marked,
    retire,
    async view(refs: readonly FavoriteRef[]) {
      let view = await store.viewWithIntents(refs);
      while (view.token && marked(view.token)) {
        await retire(view.token);
        view = await store.viewWithIntents(refs);
      }
      return view;
    },
  };
}
