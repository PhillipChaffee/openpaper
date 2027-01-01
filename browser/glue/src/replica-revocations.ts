import { confirmedScope, type Binding } from "./confirmed";
import type { ReplicaFeature } from "./replica-events";

/** Retire a selected enrollment independently of the reader's presentation lifetime.
 * @param binding - Exact replica to scope explicit revocations.
 * @param feature - Isolated preference namespace.
 * @param operations - Durable retirement and sibling announcements.
 * @param operations.scope - Optional subkeys isolating one article's enrollment.
 * @param operations.revoke - Exact retirement independent of the mounted reader.
 * @param operations.notify - Wake sibling tabs after revocation is requested and committed.
 * @returns Immediate revocation fence and idempotent durable retirement.
 */
export function replicaRevocations(
  binding: Binding,
  feature: ReplicaFeature,
  operations: {
    scope?: readonly string[];
    revoke: (token: string) => Promise<void>;
    notify: () => void;
  },
) {
  const { revoke, notify } = operations;
  const pending = new Map<string, Promise<void>>();
  const scope = JSON.stringify([
    ...confirmedScope(binding),
    ...(operations.scope ?? []),
  ]);
  const key = (token: string) =>
    "openpaper:" + feature + "-revoke:1:" + scope + ":" + token;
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
    const task = revoke(token)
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
  return { marked, retire };
}
