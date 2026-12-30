import { favorite_transition } from "../../../target/browser-store/openpaper_browser";
import { commitRows, readCheckpoint } from "./storage";

const maxRevision = 4294967295;
export const enrollmentKey = "enrollment";
const contentionMessage = "Storage generation changed";
const stale = "Favorites enrollment changed";
const corrupt = "Invalid stored Favorites row or enrollment";
const attempts = 4;
export type FavoriteRef = { item: string; generation: number };
export type FavoriteAssignment = FavoriteRef & {
  expected_revision: number;
  favorite: boolean;
};
export type FavoriteEntry = FavoriteRef & {
  revision: number;
  favorite: boolean;
};
export type Guard = () => void;
export type Page = { after: number; entries: FavoriteEntry[]; more: boolean };
type Metadata = { token: string | null; after: number; pending: string[] };
type Projection = {
  state: string;
  value: boolean;
  pending: FavoriteAssignment | null;
  intent?: string | undefined;
};
export type Action =
  | { kind: "read" }
  | { kind: "choose"; favorite: boolean }
  | { kind: "observe"; entry: FavoriteEntry }
  | { kind: "ack"; assignment: FavoriteAssignment; entry: FavoriteEntry };
export type Scope = { db: IDBDatabase; keys: readonly string[] };
export type Snapshot = {
  generation: number;
  enrollment: Metadata;
  rows: Map<string, Projection | null>;
  assignments: FavoriteAssignment[];
};
type Write = [string, unknown];

/** Reject special structured-clone objects at the storage boundary.
 * @param raw - Untrusted stored or caller-supplied value.
 * @returns A plain object whose own fields still need validation.
 */
function record(raw: unknown): Record<string, unknown> {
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
function exactKeys(raw: Record<string, unknown>, keys: string[]) {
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
function isRevision(value: unknown): value is number {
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

/** Decode the enrollment envelope before trusting its cursor or row index.
 * @param raw - Value read from IndexedDB.
 * @returns Checked metadata with a detached pending index.
 */
function decodeMetadata(raw: unknown): Metadata {
  const fields = record(raw);
  exactKeys(fields, ["token", "after", "pending"]);
  const { token, after, pending } = fields;
  if (
    (token !== null && !isToken(token)) ||
    !isRevision(after) ||
    !Array.isArray(pending)
  )
    throw Error(corrupt);
  const stored: unknown[] = pending;
  const keys = [...stored];
  if (
    !keys.every((key) => typeof key === "string") ||
    Object.keys(pending).length !== keys.length
  )
    throw Error(corrupt);
  return { token, after, pending: keys };
}

/** The durable row name is derived only from a confirmed item generation.
 * @param ref - Canonical item and generation.
 * @returns Scoped key for the opaque state.
 */
export function rowKey(ref: FavoriteRef) {
  const fields = record(ref);
  exactKeys(fields, ["item", "generation"]);
  const { item, generation } = fields;
  if (typeof item !== "string" || !isRevision(generation)) throw Error(corrupt);
  favorite_transition(
    JSON.stringify({ item, generation }),
    "null",
    '{"kind":"read"}',
  );
  return "row/" + item + "/" + String(generation);
}

/** Recover a reference from its pending index key, rejecting ambiguous encodings.
 * @param key - Stored row name.
 * @returns Confirmed identity to independently check the opaque state against.
 */
function rowRef(key: string): FavoriteRef {
  const [, item, generation] = key.split("/");
  const ref = { item: item ?? "", generation: Number(generation) };
  if (rowKey(ref) !== key) throw Error(corrupt);
  return ref;
}

/** Retry batches only with a positive protocol-sized integer limit.
 * @param limit - Caller-selected maximum assignments.
 * @returns Validated batch limit.
 */
export function batchLimit(limit: number) {
  if (!isRevision(limit) || limit === 0) throw Error(corrupt);
  return limit;
}

/** Empty enrollment carries neither upload work nor a feed position.
 * @returns Disabled enrollment metadata.
 */
export function disabled(): Metadata {
  return { token: null, after: 0, pending: [] };
}

class Contention extends Error {}

/** Reread the chosen scope after losing an atomic generation comparison.
 * @param action - Entire operation, including its pinned enrollment checks.
 * @returns Successful operation result.
 */
export async function retry<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt < attempts; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (!(error instanceof Contention)) throw error;
    }
  }
  return action();
}

/** Read and validate the enrollment without scanning the row store.
 * @param scope - Pinned replica namespace and database.
 * @returns Storage generation and checked enrollment metadata.
 */
export async function readEnrollment(scope: Scope) {
  const { generation, values: records } = await readCheckpoint(
    scope.db,
    scope.keys,
    [enrollmentKey],
  );
  return checkedEnrollment(generation, records[0]);
}

/** Validate enrollment metadata from an atomic storage snapshot.
 * @param generation - Exact selected namespace's revision.
 * @param raw - Persisted enrollment value, if present.
 * @returns Canonical enrollment and storage revision.
 */
export function checkedEnrollment(generation: number, raw: unknown) {
  const missing = raw === undefined;
  const enrollment = missing ? disabled() : decodeMetadata(raw);
  if (
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    (generation === 0) !== missing ||
    new Set(enrollment.pending).size !== enrollment.pending.length ||
    (enrollment.token === null &&
      (enrollment.after !== 0 || enrollment.pending.length !== 0))
  )
    throw Error(corrupt);
  enrollment.pending.forEach(rowRef);
  enrollment.pending.sort();
  return { generation, enrollment };
}

/** Refuse any work from a revoked or foreign enrollment.
 * @param enrollment - Checked durable metadata.
 * @param token - Enrollment captured at the beginning of an operation.
 */
export function requireToken(enrollment: Metadata, token: string) {
  if (typeof token !== "string" || enrollment.token !== token)
    throw Error(stale);
}

/** Run the authoritative Wasm state machine; its exact state string is persisted.
 * @param ref - Independently selected record identity.
 * @param state - Existing opaque state, if this enrollment knows the row.
 * @param action - Explicit transition requested by the caller.
 * @returns Checked projection and any frozen assignment.
 */
function transition(
  ref: FavoriteRef,
  state: string,
  action: Action,
): Projection {
  return JSON.parse(
    favorite_transition(JSON.stringify(ref), state, JSON.stringify(action)),
  ) as Projection;
}

/** Verify a row belongs to the current enrollment and matches its pending index.
 * @param key - Scoped row name.
 * @param raw - IndexedDB row value.
 * @param enrollment - Checked metadata supplying the token and index.
 * @returns Verified projection, or null if unknown to this enrollment.
 */
function reopen(
  key: string,
  raw: unknown,
  enrollment: Metadata,
): Projection | null {
  const projection = storedProjection(key, raw, enrollment.token);
  if (enrollment.pending.includes(key) !== (projection?.pending != null))
    throw Error(corrupt);
  return projection;
}

/** Revalidate only state written under this enrollment.
 * @param key - Scoped row name.
 * @param raw - IndexedDB value, if present.
 * @param token - Active enrollment tag.
 * @returns Canonical projection for a current row or null.
 */
function storedProjection(key: string, raw: unknown, token: string | null) {
  if (raw === undefined) return null;
  const fields = record(raw);
  if (!isToken(fields["token"]) || !Object.hasOwn(fields, "token"))
    throw Error(corrupt);
  if (fields["token"] !== token) return null;
  const intent = Object.hasOwn(fields, "intent") ? fields["intent"] : undefined;
  if (Object.hasOwn(fields, "intent")) {
    exactKeys(fields, ["token", "state", "intent"]);
    if (!isToken(intent)) throw Error(corrupt);
  } else exactKeys(fields, ["token", "state"]);
  const state = fields["state"];
  if (typeof state !== "string") throw Error(corrupt);
  const projection = transition(rowRef(key), state, { kind: "read" });
  if (projection.state !== state) throw Error(corrupt);
  return { ...projection, ...(typeof intent === "string" ? { intent } : {}) };
}

/** Read only requested identities at the generation of the checked enrollment.
 * @param scope - Pinned replica namespace and database.
 * @param select - Select requested row keys from checked metadata.
 * @returns Consistent enrollment and projected rows for the requested identities.
 */
export async function readSnapshot(
  scope: Scope,
  select: (enrollment: Metadata) => readonly string[],
): Promise<Snapshot> {
  const { enrollment, generation } = await readEnrollment(scope);
  const keys = [...new Set(select(enrollment))];
  const rows = new Map<string, Projection | null>();
  const assignments: FavoriteAssignment[] = [];
  if (keys.length === 0 || enrollment.token === null)
    return { generation, enrollment, rows, assignments };
  const saved = await readCheckpoint(scope.db, scope.keys, keys);
  if (saved.generation !== generation) throw new Contention(contentionMessage);
  keys.forEach((key, index) => {
    const row = reopen(key, saved.values[index], enrollment);
    rows.set(key, row);
    if (row?.pending) assignments.push(row.pending);
  });
  return { generation, enrollment, rows, assignments };
}

/** Commit the entire prepared change and metadata at the same generation.
 * @param scope - Pinned replica namespace and database.
 * @param snapshot - Enrollment and row generation used to prepare the change.
 * @param change - Atomic rows, metadata and synchronous live-view fence.
 * @param change.rows - Opaque state records written with the enrollment.
 * @param change.enrollment - Resulting cursor and pending index.
 * @param change.guard - Rejects a retired operation before any writes are staged.
 */
export async function publish(
  scope: Scope,
  snapshot: Pick<Snapshot, "generation">,
  change: { rows: Write[]; enrollment: Metadata; guard: Guard },
) {
  const fence = { passed: false };
  try {
    await commitRows(scope.db, scope.keys, {
      expected: snapshot.generation,
      rows: [...change.rows, [enrollmentKey, change.enrollment]],
      guard: () => {
        change.guard();
        fence.passed = true;
      },
    });
  } catch (error) {
    if (
      fence.passed &&
      error instanceof Error &&
      error.message === contentionMessage
    )
      throw new Contention(contentionMessage);
    throw error;
  }
}

/** Prepare a change from a verified snapshot, updating the pending index atomically.
 * @param snapshot - Checked current enrollment and requested rows.
 * @param edits - Proposed state machine actions for independently selected identities.
 * @param after - Last delivered revision, if a page advanced the feed.
 * @returns New opaque rows and updated enrollment metadata ready for CAS.
 */
export function prepare(
  snapshot: Snapshot,
  edits: readonly {
    ref: FavoriteRef;
    action: Action;
    intent?: string | undefined;
    replay?: boolean | undefined;
  }[],
  after = snapshot.enrollment.after,
) {
  const { enrollment } = snapshot;
  const pending = new Set(enrollment.pending);
  const rows: Write[] = [];
  for (const { ref, action, intent, replay } of edits) {
    const key = rowKey(ref);
    const previous = snapshot.rows.get(key);
    if (intent !== undefined) {
      if (!isToken(intent) || action.kind !== "choose") throw Error(corrupt);
      if (previous?.intent === intent && replay !== false) continue;
    }
    const result = transition(ref, previous?.state ?? "null", action);
    if (result.pending === null) pending.delete(key);
    else pending.add(key);
    const receipt = intent ?? previous?.intent;
    rows.push([
      key,
      {
        token: enrollment.token,
        state: result.state,
        ...(receipt ? { intent: receipt } : {}),
      },
    ]);
  }
  return {
    rows,
    enrollment: { ...enrollment, after, pending: [...pending].sort() },
  };
}
