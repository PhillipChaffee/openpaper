import { articleTransport, type ArticleSession } from "./article-transport";
import type { OrderWitness } from "./order-intent";
import { pinSession } from "./delivery-session";
import {
  confirmOrder,
  orderChoice,
  stageOrder,
  type OrderAction,
  type OrderOutcome,
} from "./order-outbox";

const invalid = "Invalid manual article order.";

const fields = ["items", "expected", "retryOperation"];
type OrderFields = {
  items: unknown;
  expected?: unknown;
  retryOperation?: unknown;
};

/** Validate the own enumerable string fields of a plain action record.
 * Stop on an unexpected enumerable key without collecting all property names.
 * Unknown hidden and symbol metadata never enter the detached choice. A known
 * field must be own and enumerable, including the operation selecting a retry.
 * @param raw - Caller-owned action before any value has been read.
 * @returns Record whose field values still require protocol validation.
 */
function orderRecord(raw: unknown): OrderFields {
  if (!raw || typeof raw !== "object" || !Object.hasOwn(raw, "items"))
    throw Error(invalid);
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== null && prototype !== Object.prototype)
    throw Error(invalid);
  for (const key in raw) {
    if (!fields.includes(key)) throw Error(invalid);
  }
  for (const key of fields) {
    if (key in raw && !Object.prototype.propertyIsEnumerable.call(raw, key))
      throw Error(invalid);
  }
  return raw as OrderFields;
}

/** Capture the complete choice before session verification can yield.
 * @param raw - Caller-owned displayed order, proposed order and retry identity.
 * @returns Bounded arrays and the exact operation selected by the caller.
 */
function pinOrder(raw: OrderAction): OrderAction {
  const action = orderRecord(raw);
  const retry = Object.hasOwn(action, "retryOperation");
  const shown = Object.hasOwn(action, "expected");
  const retryOperation = retry ? action.retryOperation : undefined;
  const original = shown ? action.expected : undefined;
  if (!retry)
    return {
      items: orderChoice(action.items),
      expected: orderChoice(original),
    };
  if (typeof retryOperation !== "string") throw Error(invalid);
  const items = orderChoice(action.items, retryOperation);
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
  session: ArticleSession & OrderWitness,
  action: OrderAction,
): Promise<OrderOutcome> {
  const choice = pinOrder(action);
  const { projection } = session;
  const selected = pinSession(session, "Invalid order session.");
  const { guard, send } = await articleTransport(
    selected,
    "Manual order timed out.",
  );
  guard();
  const pending = await stageOrder(db, selected.binding, {
    ...choice,
    guard,
    projection,
  });
  guard();
  const replyBytes = await send("/v2/mutations", pending.bytes, () => {
    guard();
    return Promise.resolve();
  });
  guard();
  return confirmOrder(db, selected.binding, {
    operation: pending.operation,
    replyBytes,
    guard,
  });
}
