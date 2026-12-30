import { isRevision } from "./favorite-validation";
import { confirmedScope, type Binding } from "./confirmed";
import type { FavoriteRef } from "./favorite-store";

export type LocalIntent = {
  token: string;
  id: string;
  raw: string;
  value: boolean;
  revision: number;
};
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;

/** Validate the exact per-article record before recovery.
 * @param raw - Stored local intent envelope or absent value.
 * @param key - Exact replica, enrollment and confirmed generation being restored.
 * @returns Checked recovery record when its identities and choice are canonical.
 */
function decodeIntent(
  raw: string | null,
  key: string,
): LocalIntent | undefined {
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as {
    token?: unknown;
    id?: unknown;
    value?: unknown;
    revision?: unknown;
  } | null;
  if (
    !parsed ||
    typeof parsed.token !== "string" ||
    !uuid.test(parsed.token) ||
    typeof parsed.id !== "string" ||
    !uuid.test(parsed.id) ||
    typeof parsed.value !== "boolean" ||
    !isRevision(parsed.revision)
  )
    return undefined;
  const { token, id, value, revision } = parsed;
  if (JSON.stringify({ token, id, value, revision, key }) !== raw)
    return undefined;
  return { token, id, raw, value, revision };
}

/** Retain one latest explicit choice per enrollment and confirmed generation across navigation.
 * @param binding - Pinned replica whose verified rows authorize recovery.
 * @returns Exact enrollment and item-scoped local intent operations.
 */
export function favoriteIntents(binding: Binding) {
  const prefix = "openpaper:favorites-intent:1:";
  const scope = confirmedScope(binding);
  const key = (token: string, ref: FavoriteRef) =>
    prefix + JSON.stringify([...scope, token, ref.item, ref.generation]);
  return {
    save(
      ...[token, ref, value, revision = 0]: [
        string,
        FavoriteRef,
        boolean,
        number?,
      ]
    ): LocalIntent | undefined {
      try {
        const id = crypto.randomUUID();
        const name = key(token, ref);
        const raw = JSON.stringify({ token, id, value, revision, key: name });
        localStorage.setItem(name, raw);
        return { token, id, raw, value, revision };
      } catch {
        return undefined;
      }
    },
    read(token: string, ref: FavoriteRef): LocalIntent | undefined {
      try {
        const name = key(token, ref);
        const saved = decodeIntent(localStorage.getItem(name), name);
        return saved?.token === token ? saved : undefined;
      } catch {
        return undefined;
      }
    },
    matches(token: string, ref: FavoriteRef, intent: LocalIntent) {
      try {
        return (
          intent.token === token &&
          localStorage.getItem(key(token, ref)) === intent.raw
        );
      } catch {
        return undefined;
      }
    },
  };
}
