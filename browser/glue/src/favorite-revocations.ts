import { confirmedScope, type Binding } from "./confirmed";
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
  const pending = new Map<string, Promise<void>>();
  const scope = JSON.stringify(confirmedScope(binding));
  const key = (token: string) =>
    "openpaper:favorites-revoke:1:" + scope + ":" + token;
  const marked = (token: string) => {
    if (pending.has(token)) return true;
    try {
      return localStorage.getItem(key(token)) === "off";
    } catch {
      return undefined;
    }
  };
  const retire = (token: string) => {
    const existing = pending.get(token);
    if (existing) return existing;
    try {
      localStorage.setItem(key(token), "off");
    } catch {
      /* Start exact durable retirement even when the synchronous backup is unavailable. */
    }
    notify();
    const task = store
      .revoke(token)
      .then(() => {
        try {
          localStorage.removeItem(key(token));
        } catch {
          /* A retired token can never revoke a new generation. */
        }
        notify();
      })
      .finally(() => {
        pending.delete(token);
      });
    pending.set(token, task);
    return task;
  };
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
