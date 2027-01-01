import { articleTransport, type ArticleSession } from "./article-transport";
import { pinSession } from "./delivery-session";
import {
  confirmOrder,
  orderChoice,
  stageOrder,
  type OrderAction,
  type OrderOutcome,
} from "./order-outbox";

const invalid = "Invalid manual article order.";

/** Capture the complete choice before session verification can yield.
 * @param raw - Caller-owned displayed order, proposed order and retry identity.
 * @returns Bounded arrays and the exact operation selected by the caller.
 */
function pinOrder(raw: unknown): OrderAction {
  if (!raw || typeof raw !== "object" || !Object.hasOwn(raw, "items"))
    throw Error(invalid);
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== null && prototype !== Object.prototype)
    throw Error(invalid);
  for (const key in raw) {
    if (key !== "items" && key !== "expected" && key !== "retryOperation")
      throw Error(invalid);
  }
  const action = raw as OrderAction;
  const retry = Object.hasOwn(action, "retryOperation");
  const shown = Object.hasOwn(action, "expected");
  if ((!retry && "retryOperation" in raw) || (!shown && "expected" in raw))
    throw Error(invalid);
  const retryOperation = retry ? action.retryOperation : undefined;
  if (retry && typeof retryOperation !== "string") throw Error(invalid);
  const original = shown ? action.expected : undefined;
  const items = orderChoice(action.items, retryOperation);
  if (retryOperation === undefined)
    return { items, expected: orderChoice(original) };
  return shown
    ? { items, expected: orderChoice(original), retryOperation }
    : { items, retryOperation };
}

/** Deliver one manual reorder using the verified bytes of its reservation.
 * @param db - Reader database holding the shared device queue.
 * @param session - Mounted replica, cookie identity and initiating view.
 * @param action - Complete proposed order with its displayed original or exact retry operation.
 * @returns Verified terminal outcome. Downloads supply the displayed order.
 */
export async function deliverOrder(
  db: IDBDatabase,
  session: ArticleSession,
  action: OrderAction,
): Promise<OrderOutcome> {
  const choice = pinOrder(action);
  const selected = pinSession(session, "Invalid order session.");
  const { guard, send } = await articleTransport(
    selected,
    "Manual order timed out.",
  );
  guard();
  const pending = await stageOrder(db, selected.binding, { ...choice, guard });
  guard();
  const replyBytes = await send("/v2/mutations", pending.bytes);
  guard();
  return confirmOrder(db, selected.binding, {
    operation: pending.operation,
    replyBytes,
    guard,
  });
}
