import { reading_position_transition } from "../../../target/browser-store/openpaper_browser";
import type {
  PositionAssignment,
  PositionEntry,
  PositionRef,
} from "./reading-position-transport";

const corrupt = "Invalid stored reading position row or enrollment";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const refFields = ["item", "generation", "digest", "length"];
const entryFields = ["item", "generation", "digest", "revision", "offset"];
const rowPrefix = "row/";

export type Action =
  | { kind: "read" }
  | { kind: "move"; offset: number }
  | { kind: "observe"; entry: PositionEntry }
  | { kind: "ack"; assignment: PositionAssignment; entry: PositionEntry };
export type Projection = {
  state: string;
  revision: number;
  offset: number | null;
  value: number | null;
  pending: PositionAssignment | null;
  conflict: boolean;
};
export type Row = {
  projection: Projection;
  receipt: string | null;
  acknowledged?: number;
};
export type Movement = { receipt: string; offset: number; revision: number };
export type JournalRequest = Movement & {
  token: string;
  ref: PositionRef;
  recovering: boolean;
  guard: () => void;
  retiredReceipt?: string | null;
};
export type Enrollment = {
  token: string | null;
  pending: Map<string, PositionRef>;
};

/** Require a plain record with precisely the named own data fields.
 * @param raw - Untrusted caller or structured-clone value.
 * @param keys - Complete set of supported field names.
 * @returns The checked fields, with values still untrusted.
 */
function record(
  raw: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (
    raw === null ||
    typeof raw !== "object" ||
    Object.getPrototypeOf(raw) !== Object.prototype ||
    Reflect.ownKeys(raw).length !== keys.length ||
    !keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(raw, key);
      return (
        descriptor?.enumerable === true && Object.hasOwn(descriptor, "value")
      );
    })
  )
    throw Error(corrupt);
  return raw as Record<string, unknown>;
}

/** Reject coercion before passing a coordinate to the Rust reducer.
 * @param raw - Candidate coordinate or revision.
 * @returns Number with an exact integer representation.
 */
function integer(raw: unknown): number {
  if (
    typeof raw !== "number" ||
    !Number.isSafeInteger(raw) ||
    Object.is(raw, -0)
  )
    throw Error(corrupt);
  return raw;
}

/** Check the complete canonical UUIDv4 encoding used for enrollment and movement.
 * @param raw - Untrusted token supplied by a caller or loaded from storage.
 * @returns Whether the token is a valid lowercase UUIDv4.
 */
export function isToken(raw: unknown): raw is string {
  return typeof raw === "string" && uuid.test(raw);
}

/** Enforce canonical UUIDv4 enrollment and movement marker encodings.
 * @param raw - Stored or explicitly journaled token.
 * @returns Verified token, or null for absence.
 */
function optionalToken(raw: unknown): string | null {
  if (raw === null) return null;
  if (!isToken(raw)) throw Error(corrupt);
  return raw;
}

/** Validate a movement marker supplied with an explicit user action.
 * @param raw - Journal identifier that must be present when supplied.
 * @returns The canonical UUID recorded with the transition.
 */
export function checkedReceipt(raw: unknown): string {
  const receipt = optionalToken(raw);
  if (receipt === null) throw Error(corrupt);
  return receipt;
}

/** Pack independently selected reference fields without coercion or hidden members.
 * @param fields - Exact plain reference or assignment fields.
 * @returns Detached selection for the reducer.
 */
function reference(fields: Record<string, unknown>): PositionRef {
  const { item, generation, digest, length } = fields;
  if (typeof item !== "string" || typeof digest !== "string")
    throw Error(corrupt);
  return {
    item,
    generation: integer(generation),
    digest,
    length: integer(length),
  };
}

/** Snapshot a reference before any async storage work and verify it with the core.
 * @param raw - Caller-selected exact text coordinate.
 * @returns An independently verified detached position reference.
 */
export function checkedRef(raw: unknown): PositionRef {
  const ref = reference(record(raw, refFields));
  transition(ref, "null", { kind: "read" });
  return ref;
}

/** Snapshot a frozen assignment before any asynchronous work.
 * @param raw - The exact conditional request previously obtained from the queue.
 * @returns Checked plain fields for the authoritative acknowledgement.
 */
export function checkedAssignment(raw: unknown): PositionAssignment {
  const fields = record(raw, [...refFields, "expected_revision", "offset"]);
  return {
    ...reference(fields),
    expected_revision: integer(fields["expected_revision"]),
    offset: integer(fields["offset"]),
  };
}

/** Snapshot an independently verified server entry without normalizing malformed numbers.
 * @param raw - Entry to present to the reducer.
 * @returns Detached wire entry with exactly the supported fields.
 */
export function checkedEntry(raw: unknown): PositionEntry {
  const fields = record(raw, entryFields);
  const { item, digest, generation, revision, offset } = fields;
  if (typeof item !== "string" || typeof digest !== "string")
    throw Error(corrupt);
  return {
    item,
    digest,
    generation: integer(generation),
    revision: integer(revision),
    offset: offset === null ? null : integer(offset),
  };
}

/** Reject invalid numeric movement input even when replaying a consumed marker.
 * @param raw - Proposed Unicode scalar index.
 * @returns An exact integer to submit to the reducer.
 */
export function checkedOffset(raw: unknown) {
  return integer(raw);
}

/** Validate a journal movement and its exact observed revision with the core.
 * @param ref - Independently checked plaintext selection.
 * @param raw - Marker fields, still untrusted when loaded from preferences.
 * @returns Detached movement and single-use receipt.
 */
export function checkedMovement(ref: PositionRef, raw: unknown): Movement {
  const fields = record(raw, ["receipt", "offset", "revision"]);
  const receipt = checkedReceipt(fields["receipt"]);
  const offset = checkedOffset(fields["offset"]);
  const revision = integer(fields["revision"]);
  transition(ref, "null", { kind: "move", offset });
  const { item, generation, digest } = ref;
  transition(ref, "null", {
    kind: "observe",
    entry: {
      item,
      generation,
      digest,
      revision,
      offset: revision === 0 ? null : offset,
    },
  });
  return { receipt, offset, revision };
}

/** Detach an exact journal transition before any asynchronous store operation.
 * @param request - Captured scalar, authority revision and enrollment fence.
 * @returns A move action with the information needed for the atomic revision comparison.
 */
export function checkedJournalEdit(request: JournalRequest) {
  const { token, recovering, guard, receipt, revision, offset } = request;
  const ref = checkedRef(request.ref);
  const movement = checkedMovement(ref, { receipt, revision, offset });
  return {
    token: checkedReceipt(token),
    ref,
    guard,
    receipt:
      recovering || request.retiredReceipt === undefined
        ? receipt
        : optionalToken(request.retiredReceipt),
    action: { kind: "move" as const, offset: movement.offset },
    journal: { ...movement, recovering },
  };
}

/** Address one position authority by the exact wire document identity.
 * @param ref - Validated document reference.
 * @returns Durable row name, independent of caller-supplied length.
 */
export function rowKey(ref: PositionRef) {
  return rowPrefix + ref.item + "/" + String(ref.generation) + "/" + ref.digest;
}

/** Preserve the independently validated scalar length in the pending index.
 * @param ref - Exact selection associated with the pending row.
 * @returns Reversible key for verifying opaque state loaded from IndexedDB.
 */
export function indexKey(ref: PositionRef) {
  return rowKey(ref) + "/" + String(ref.length);
}

/** Read a bounded queue in first enqueue order with an optional exact preference.
 * @param enrollment - Checked durable queue.
 * @param limit - Validated positive batch size.
 * @param preferred - Optional independently selected current document.
 * @returns References for the rows to verify against the same generation.
 */
export function selectPending(
  enrollment: Enrollment,
  limit: number,
  preferred?: PositionRef,
) {
  const indexed = preferred && enrollment.pending.get(rowKey(preferred));
  const refs: PositionRef[] = [];
  if (preferred && indexed && indexKey(indexed) === indexKey(preferred))
    refs.push(indexed);
  for (const ref of enrollment.pending.values()) {
    if (refs.length === limit) break;
    if (ref !== refs[0]) refs.push(ref);
  }
  return refs;
}

/** Return only the values needed to present an explicit position transition.
 * @param projection - Result from the validated reducer.
 * @returns Authoritative coordinate, projected coordinate and conflict flag.
 */
export function position(projection: Projection) {
  const { revision, offset, value, conflict } = projection;
  return { revision, offset, value, conflict };
}

/** Permit revision equality or a freshly confirmed immediate own successor.
 * @param row - Current exact document authority at the write generation.
 * @param request - Captured revision, receipt and recovery mode.
 * @returns Whether this receipt can be newly consumed at this authority.
 */
export function acceptsMovement(
  row: Row | null | undefined,
  request: Movement & { recovering: boolean },
) {
  return (
    row?.receipt !== request.receipt &&
    ((row?.projection.revision ?? 0) === request.revision ||
      (!request.recovering && row?.acknowledged === request.revision + 1))
  );
}

/** Retain proof of an exact own acknowledgement only at that authority revision.
 * @param row - Previously verified state, or absence.
 * @param projection - Validated resulting authority and conflict outcome.
 * @param action - Transition which produced the resulting authority.
 * @returns Optional proof that the current revision came from an own assignment.
 */
export function acknowledgement(
  row: Row | null | undefined,
  projection: Projection,
  action: Action,
) {
  if (
    (action.kind === "ack" && !projection.conflict) ||
    row?.acknowledged === projection.revision
  )
    return { acknowledged: projection.revision };
  return {};
}

/** Empty metadata contains neither enrollment authority nor pending work.
 * @returns A disabled enrollment with a detached queue.
 */
export function disabled(): Enrollment {
  return { token: null, pending: new Map() };
}

/** Decode and cross-check the durable enrollment index without reading article bodies.
 * @param raw - Metadata value at the same generation as the storage checkpoint.
 * @returns An ordered queue with one entry per exact document identity.
 */
export function decodeEnrollment(raw: unknown): Enrollment {
  const fields = record(raw, ["token", "pending"]);
  const token = optionalToken(fields["token"]);
  const queue: unknown = fields["pending"];
  if (!Array.isArray(queue)) throw Error(corrupt);
  const stored: unknown[] = queue;
  if (
    Object.keys(stored).length !== stored.length ||
    (token === null && stored.length !== 0)
  )
    throw Error(corrupt);
  const pending = new Map<string, PositionRef>();
  for (const key of stored) {
    const ref = indexRef(key);
    const row = rowKey(ref);
    if (pending.has(row)) throw Error(corrupt);
    pending.set(row, ref);
  }
  return { token, pending };
}

/** Recover a selection without accepting ambiguous key encodings.
 * @param raw - Pending index member loaded from storage.
 * @returns Exact reference independently checked against supported core types.
 */
function indexRef(raw: unknown) {
  if (typeof raw !== "string") throw Error(corrupt);
  const [, item, generation, digest, length] = raw.split("/");
  const ref = checkedRef({
    item,
    generation: Number(generation),
    digest,
    length: Number(length),
  });
  if (indexKey(ref) !== raw) throw Error(corrupt);
  return ref;
}

/** Serialize only the supported metadata fields in original enqueue order.
 * @param enrollment - Checked consent and queue.
 * @returns Durable plain envelope.
 */
export function packEnrollment(enrollment: Enrollment) {
  return {
    token: enrollment.token,
    pending: [...enrollment.pending.values()].map(indexKey),
  };
}

/** Run the authoritative reducer and retain its canonical opaque state string.
 * @param ref - Independently selected text identity and length.
 * @param state - Existing state for this enrollment or JSON null.
 * @param action - Transition explicitly requested by the caller.
 * @returns Core projection including any immutable pending assignment.
 */
export function transition(
  ref: PositionRef,
  state: string,
  action: Action,
): Projection {
  return JSON.parse(
    reading_position_transition(
      JSON.stringify(ref),
      state,
      JSON.stringify(action),
    ),
  ) as Projection;
}

/** Reopen only state belonging to this enrollment, checking the pending index as well.
 * @param ref - Independently selected row identity and scalar length.
 * @param raw - Untrusted value from the row store.
 * @param enrollment - Checked enrollment and queue.
 * @returns Current projected row or null for an unknown document.
 */
export function reopen(
  ref: PositionRef,
  raw: unknown,
  enrollment: Enrollment,
): Row | null {
  const row = storedRow(ref, raw, enrollment.token);
  const queued = enrollment.pending.get(rowKey(ref));
  if ((queued !== undefined) !== (row?.projection.pending != null))
    throw Error(corrupt);
  if (queued && indexKey(queued) !== indexKey(ref)) throw Error(corrupt);
  return row;
}

/** Validate the persisted envelope and canonical reducer state.
 * @param ref - Independently checked document identity and length.
 * @param raw - Stored structured-clone value, if any.
 * @param token - Currently active consent.
 * @returns The verified state for the current token or null.
 */
function storedRow(
  ref: PositionRef,
  raw: unknown,
  token: string | null,
): Row | null {
  if (raw === undefined) return null;
  const keys = ["token", "state", "receipt"];
  if (
    raw !== null &&
    typeof raw === "object" &&
    Object.hasOwn(raw, "acknowledged")
  )
    keys.push("acknowledged");
  const fields = record(raw, keys);
  const storedToken = optionalToken(fields["token"]);
  if (storedToken === null) throw Error(corrupt);
  if (storedToken !== token) return null;
  const state = fields["state"];
  if (typeof state !== "string") throw Error(corrupt);
  const receipt = optionalToken(fields["receipt"]);
  const projection = transition(ref, state, { kind: "read" });
  if (projection.state !== state) throw Error(corrupt);
  if (!Object.hasOwn(fields, "acknowledged")) return { projection, receipt };
  const acknowledged = integer(fields["acknowledged"]);
  if (acknowledged === 0 || acknowledged !== projection.revision)
    throw Error(corrupt);
  return { projection, receipt, acknowledged };
}
