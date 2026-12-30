import { confirmedScope, type Binding } from "./confirmed";
import type { FavoriteRef } from "./favorite-store";

export type LocalIntent = { raw: string; value: boolean };
const intentFields = 2;

/** Retain an explicit choice across immediate navigation before IndexedDB commits.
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
        const raw = JSON.stringify({ id: crypto.randomUUID(), value });
        localStorage.setItem(key(token, ref), raw);
        return { raw, value };
      } catch {
        return undefined;
      }
    },
    read(token: string, ref: FavoriteRef): LocalIntent | undefined {
      try {
        const raw = localStorage.getItem(key(token, ref));
        if (!raw) return undefined;
        const parsed = JSON.parse(raw) as {
          id?: unknown;
          value?: unknown;
        } | null;
        if (
          !parsed ||
          typeof parsed.id !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
            parsed.id,
          ) ||
          typeof parsed.value !== "boolean" ||
          Object.keys(parsed).length !== intentFields
        )
          return undefined;
        return { raw, value: parsed.value };
      } catch {
        return undefined;
      }
    },
    matches(token: string, ref: FavoriteRef, intent: LocalIntent) {
      try {
        return localStorage.getItem(key(token, ref)) === intent.raw;
      } catch {
        return true;
      }
    },
    clear(token: string, ref: FavoriteRef, intent: LocalIntent) {
      try {
        const name = key(token, ref);
        if (localStorage.getItem(name) === intent.raw)
          localStorage.removeItem(name);
      } catch {
        // The queued write remains durable even if its local backup cannot be removed.
      }
    },
  };
}
