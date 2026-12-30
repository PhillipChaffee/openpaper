import { confirmedScope, type Binding } from "./confirmed";
import type { FavoriteRef } from "./favorite-store";

export type LocalIntent = {
  token: string;
  id: string;
  raw: string;
  value: boolean;
};
const intentFields = 3;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;

/** Validate the exact per-article record before recovery.
 * @param raw - Stored local intent envelope or absent value.
 * @returns Checked recovery record when its identities and choice are canonical.
 */
function decodeIntent(raw: string | null): LocalIntent | undefined {
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as {
    token?: unknown;
    id?: unknown;
    value?: unknown;
  } | null;
  if (
    !parsed ||
    typeof parsed.token !== "string" ||
    !uuid.test(parsed.token) ||
    typeof parsed.id !== "string" ||
    !uuid.test(parsed.id) ||
    typeof parsed.value !== "boolean" ||
    Object.keys(parsed).length !== intentFields
  )
    return undefined;
  return { token: parsed.token, id: parsed.id, raw, value: parsed.value };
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
      token: string,
      ref: FavoriteRef,
      value: boolean,
    ): LocalIntent | undefined {
      try {
        const id = crypto.randomUUID();
        const raw = JSON.stringify({ token, id, value });
        localStorage.setItem(key(token, ref), raw);
        return { token, id, raw, value };
      } catch {
        return undefined;
      }
    },
    read(token: string, ref: FavoriteRef): LocalIntent | undefined {
      try {
        const saved = decodeIntent(localStorage.getItem(key(token, ref)));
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
