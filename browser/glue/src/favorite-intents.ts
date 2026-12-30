import { confirmedScope, type Binding } from "./confirmed";
import type { FavoriteRef } from "./favorite-store";

export type LocalIntent = { id: string; raw: string; value: boolean };
const intentFields = 2;

/** Validate an exact per-article record before it can enter the durable choice queue.
 * @param raw - Stored local intent envelope or absent value.
 * @returns Checked recovery record when its identifier and choice are canonical.
 */
function decodeIntent(raw: string | null): LocalIntent | undefined {
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as { id?: unknown; value?: unknown } | null;
  if (
    !parsed ||
    typeof parsed.id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u.test(
      parsed.id,
    ) ||
    typeof parsed.value !== "boolean" ||
    Object.keys(parsed).length !== intentFields
  )
    return undefined;
  return { id: parsed.id, raw, value: parsed.value };
}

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
        const id = crypto.randomUUID();
        const raw = JSON.stringify({ id, value });
        localStorage.setItem(key(token, ref), raw);
        return { id, raw, value };
      } catch {
        return undefined;
      }
    },
    read(token: string, ref: FavoriteRef): LocalIntent | undefined {
      try {
        return decodeIntent(localStorage.getItem(key(token, ref)));
      } catch {
        return undefined;
      }
    },
    matches(
      token: string,
      ref: FavoriteRef,
      options: { intent: LocalIntent; allowAbsent?: boolean | undefined },
    ) {
      try {
        const raw = localStorage.getItem(key(token, ref));
        return (
          raw === options.intent.raw || (raw === null && !!options.allowAbsent)
        );
      } catch {
        return undefined;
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
