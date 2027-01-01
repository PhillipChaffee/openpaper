import { confirmedScope, type Binding } from "./confirmed";
import type { ReplicaFeature } from "./replica-events";

/** Article consent reserves one writable slot per fresh token. Neither an
 * ordinary wake nor a different token can undo a withdrawal. Other replica
 * features retain their original opt-out marker semantics.
 * @param prefix - Keys for this feature, replica and optional article scope.
 * @param requiresPermit - Whether a missing slot means withdrawal.
 * @returns Exact-token permit preparation, inspection and cleanup.
 */
function revocationSlots(prefix: string, requiresPermit: boolean) {
  const marked = (token: string) => {
    try {
      const value = localStorage.getItem(prefix + token);
      if (!requiresPermit) return value === "off";
      if (value === null || value === "off") return true;
      return value === "yes" ? false : undefined;
    } catch {
      return undefined;
    }
  };
  const clear = (token: string) => {
    try {
      localStorage.removeItem(prefix + token);
    } catch {
      // An obsolete token cannot affect a different enrollment.
    }
  };
  const prepare = async (token: string, commit: () => Promise<unknown>) => {
    // Allocate before consent becomes visible. Never recreate a missing permit
    // from a checkpoint, even if a previous durable Pause did not finish.
    try {
      localStorage.setItem(prefix + token, "yes");
    } catch {
      return false;
    }
    if (marked(token) !== false) {
      clear(token);
      return false;
    }
    try {
      await commit();
      return true;
    } catch (error) {
      clear(token);
      throw error;
    }
  };

  return { marked, clear, prepare };
}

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
  const prefix = "openpaper:" + feature + "-revoke:1:" + scope + ":";
  const requiresPermit = feature === "article-annotations";
  const slots = revocationSlots(prefix, requiresPermit);
  const marked = (token: string) => pending.has(token) || slots.marked(token);
  const retire = (token: string) => {
    const existing = pending.get(token);
    if (existing) return existing;
    try {
      localStorage.setItem(prefix + token, "off");
    } catch {
      // Even when a same-sized replacement fails, deletion fences this token.
      if (requiresPermit) slots.clear(token);
    }
    notify();
    const task = revoke(token)
      .then(() => {
        slots.clear(token);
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
    prepare: slots.prepare,
    owns: (key: string) => key.startsWith(prefix),
  };
}
