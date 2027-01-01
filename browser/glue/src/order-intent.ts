import { validate_order_choice } from "../../../target/browser-store/openpaper_browser";
import type { Binding } from "./confirmed";
import type { ArticleSnapshot } from "./resources";

/** Identify the complete verified list, including membership of hidden rows.
 * @param snapshot - Bounded Wasm projection in feed order.
 * @returns Local comparison key, independent of cursor-only refreshes.
 */
export function orderProjection(snapshot: ArticleSnapshot) {
  return JSON.stringify([
    snapshot.summaries.map(({ id, generation, lifecycle, folder }) => [
      id,
      generation,
      lifecycle,
      folder,
    ]),
    snapshot.organization,
  ]);
}

export type OrderWitness = { projection?: string | undefined };

export const orderKey = "pending-order";
type Items = readonly string[];
export type OrderSelection = Readonly<{ items: Items; expected: Items }>;
export type OrderIntent = OrderSelection &
  Readonly<{ operation: string; sequence: number }>;
export type PendingOrder = OrderIntent & Readonly<{ bytes: Uint8Array }>;
const invalid = "Invalid manual article order.";
const minItems = 2;
const maxItems = 4096;
const perItem = 44;
const overhead = 4096;
const maxId = 64;
const maxSequence = 0xffffffff;
const fields = ["items", "expected", "sequence", "operation"];
const enumerable = (object: object, key: PropertyKey) =>
  Object.prototype.propertyIsEnumerable.call(object, key);

/** Check the enumerable string fields preserved by IndexedDB structured clone.
 * Stop on the first excess key without collecting property names. The engine may
 * enumerate keys internally and a Proxy can run its own trap. Non-enumerable
 * and symbol properties do not survive storage or enter the detached copy.
 * @param object - Candidate dense ID array or persisted marker.
 * @param expected - Maximum and required number of own enumerable fields.
 */
function checkFieldCount(object: object, expected: number) {
  let seen = 0;
  for (const key in object) {
    if (Object.hasOwn(object, key) && ++seen > expected) throw Error(invalid);
  }
  if (seen !== expected) throw Error(invalid);
}

/** Bound each string argument before wasm-bindgen copies its UTF-8 representation.
 * @param value - Detached tuple or original order containing bounded fields.
 * @param count - Number of articles in this particular argument.
 * @returns JSON within both metadata and absolute wire limits.
 */
function boundedJson(value: unknown, count: number) {
  const json = JSON.stringify(value);
  const limit = overhead + perItem * count;
  if (json.length > limit || new TextEncoder().encode(json).length > limit)
    throw Error(invalid);
  return json;
}

/** Pin exactly the proposed ordered IDs, independent of caller-owned arrays.
 * @param raw - Complete ordered list, including hidden articles.
 * @param retryOperation - Optional identity of the original reservation.
 * @returns Detached ordered IDs checked by the Rust protocol parser.
 */
export function orderChoice(raw: unknown, retryOperation?: string): string[] {
  if (!Array.isArray(raw)) throw Error(invalid);
  const count = raw.length;
  if (
    !Number.isInteger(count) ||
    count < minItems ||
    count > maxItems ||
    (retryOperation !== undefined &&
      (typeof retryOperation !== "string" || retryOperation.length > maxId))
  )
    throw Error(invalid);
  checkFieldCount(raw, count);
  const items: string[] = [];
  for (let index = 0; index < count; index++) {
    if (!enumerable(raw, index)) throw Error(invalid);
    const id: unknown = raw[index];
    if (typeof id !== "string" || id.length > maxId) throw Error(invalid);
    items.push(id);
  }
  validate_order_choice(boundedJson([items, retryOperation ?? null], count));
  return items;
}

/** Serialize the independently committed displayed order for reservation or recovery.
 * @param expected - Detached, validated original order.
 * @returns Bounded original array for the Wasm verifier.
 */
export function expectedJson(expected: Items) {
  return boundedJson(expected, expected.length);
}

/** Serialize the chosen order and its independently selected replica.
 * @param binding - Validated live replica binding.
 * @param intent - Bounded ID list and reserved identity.
 * @returns Bounded Wasm intent tuple.
 */
export function orderJson(binding: Binding, intent: OrderIntent) {
  const { items, operation, sequence } = intent;
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > maxSequence)
    throw Error(invalid);
  return boundedJson([binding, items, operation, sequence], items.length);
}

/** Recover both orders from the selected library's independent marker.
 * @param raw - Untrusted IndexedDB marker.
 * @returns Copied fields validated independently of the frozen POST and receipt.
 */
export function orderIntent(raw: unknown): OrderIntent {
  const data = raw as Partial<OrderIntent> | null;
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    ArrayBuffer.isView(data) ||
    !fields.every((key) => enumerable(data, key))
  )
    throw Error(invalid);
  checkFieldCount(data, fields.length);
  const { items, expected, operation, sequence } = data;
  if (typeof operation !== "string" || typeof sequence !== "number")
    throw Error(invalid);
  return {
    items: orderChoice(items, operation),
    expected: orderChoice(expected),
    operation,
    sequence,
  };
}
