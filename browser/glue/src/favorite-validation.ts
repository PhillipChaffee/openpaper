export const corrupt = "Invalid stored Favorites row or enrollment";
const maxRevision = 4294967295;
/** Reject special structured-clone objects at the storage boundary.
 * @param raw - Untrusted stored or caller-supplied value.
 * @returns A plain object whose own fields still need validation.
 */
export function record(raw: unknown): Record<string, unknown> {
  if (
    raw === null ||
    typeof raw !== "object" ||
    Object.getPrototypeOf(raw) !== Object.prototype
  )
    throw Error(corrupt);
  return raw as Record<string, unknown>;
}

/** Require all named fields and reject extras before reading their values.
 * @param raw - Plain envelope to inspect.
 * @param keys - Complete set of persisted field names.
 */
export function exactKeys(raw: Record<string, unknown>, keys: string[]) {
  if (
    Object.keys(raw).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(raw, key))
  )
    throw Error(corrupt);
}

/** Check an actual JS number in the protocol's unsigned 32-bit range.
 * @param value - Untrusted numeric field.
 * @returns Whether it fits the wire revision range.
 */
export function isRevision(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= maxRevision
  );
}

/** Check the UUID version and variant used by crypto.randomUUID.
 * @param value - Persisted enrollment identity.
 * @returns Whether the token has the complete UUIDv4 encoding.
 */
export function isToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/iu.test(
      value,
    )
  );
}

/** Check optional receipts as part of the exact stored envelope.
 * @param fields - Persisted row from the active enrollment.
 * @returns The local choice and acknowledged assignment receipts.
 */
export function checkedReceipts(fields: Record<string, unknown>) {
  const keys = ["token", "state"];
  let intent, accepted;
  if (Object.hasOwn(fields, "intent")) {
    keys.push("intent");
    intent = fields["intent"];
    if (!isToken(intent)) throw Error(corrupt);
  }
  if (Object.hasOwn(fields, "accepted")) {
    keys.push("accepted");
    accepted = fields["accepted"];
    if (!isRevision(accepted)) throw Error(corrupt);
  }
  exactKeys(fields, keys);
  return { intent, accepted };
}
