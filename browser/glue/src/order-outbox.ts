import {
  confirmEdit,
  reserveEdit,
  type ArchiveOutcome,
  type ConfirmAction,
} from "./archive-outbox";
import { archiveLibrary, selection } from "./archive-outbox-store";
import type { Binding } from "./confirmed";
import { orderedHead } from "./folder-outbox";
import {
  orderChoice,
  orderKey,
  type OrderSelection,
  type OrderWitness,
  type PendingOrder,
} from "./order-intent";

export { orderChoice, type PendingOrder } from "./order-intent";
export type OrderAction =
  | (OrderSelection & { retryOperation?: never })
  | Readonly<{
      items: readonly string[];
      retryOperation: string;
      expected?: readonly string[];
    }>;
export type OrderOutcome = ArchiveOutcome;
const changed = "The pending manual order changed.";

/** Recover the verified original request when the order leads the device queue.
 * @param db - Authoritative browser store.
 * @param binding - Selected replica and device.
 * @param guard - Live session and view fence.
 * @returns Detached original reservation when eligible.
 */
export async function readPendingOrder(
  db: IDBDatabase,
  binding: Binding,
  guard: () => void,
): Promise<PendingOrder | undefined> {
  const view = selection(binding, guard);
  const { edit } = await orderedHead(db, await archiveLibrary(db, view));
  view.check();
  return edit && "expected" in edit ? edit : undefined;
}

const matches = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/** Reserve a complete reorder or recover the exact earlier explicit selection.
 * @param db - Authoritative browser store.
 * @param binding - Selected replica and device.
 * @param action - Complete proposed order, original displayed order or retry identity, and live guard.
 * @returns Verified original POST, sequence and both detached orders.
 */
export async function stageOrder(
  db: IDBDatabase,
  binding: Binding,
  action: OrderAction & OrderWitness & { guard: () => void },
): Promise<PendingOrder> {
  if (
    !Object.hasOwn(action, "items") ||
    !Object.hasOwn(action, "guard") ||
    ("retryOperation" in action && !Object.hasOwn(action, "retryOperation")) ||
    ("expected" in action && !Object.hasOwn(action, "expected"))
  )
    throw Error(changed);
  const { retryOperation, guard, items: proposed, expected: original } = action;
  const items = orderChoice(proposed, retryOperation);
  if (retryOperation !== undefined) {
    const expected = original === undefined ? undefined : orderChoice(original);
    const saved = await readPendingOrder(db, binding, guard);
    if (
      saved?.operation !== retryOperation ||
      !matches(items, saved.items) ||
      (expected && !matches(expected, saved.expected))
    )
      throw Error(changed);
    return saved;
  }
  const expected = orderChoice(original);
  const saved = await reserveEdit(db, binding, {
    choice: { items, expected },
    displayed: undefined,
    projection: action.projection,
    guard,
  });
  if (!("expected" in saved)) throw Error(changed);
  return saved;
}

/** Consume only the matching order after a verified terminal reply.
 * @param db - Authoritative browser store.
 * @param binding - Selected replica and device.
 * @param action - Original operation, bounded reply bytes and live guard.
 * @returns Verified terminal result.
 */
export function confirmOrder(
  db: IDBDatabase,
  binding: Binding,
  action: ConfirmAction,
): Promise<OrderOutcome> {
  return confirmEdit(db, binding, { action, key: orderKey });
}
