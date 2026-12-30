import { confirmedScope, type Binding } from "./confirmed";
import type {
  PositionAssignment,
  PositionEntry,
  PositionRef,
} from "./reading-position-transport";
import {
  checkedAssignment,
  checkedEntry,
  checkedOffset,
  checkedReceipt,
  checkedRef,
  disabled,
  indexKey,
  isToken,
  packEnrollment,
  reopen,
  rowKey,
  transition,
  type Action,
  type Enrollment,
  type Projection,
  type Row,
} from "./reading-position-store-records";
import { commitRows, readCheckpoint } from "./storage";
import {
  enrollmentKey,
  readEnrollment,
  revokePositionEnrollment,
} from "./reading-position-retirement";

const contender = "Storage generation changed";
const corrupt = "Invalid stored reading position checkpoint";
const stale = "Reading position enrollment changed";
const attempts = 4;
const batchSize = 8;
type Guard = () => void;
type Scope = { db: IDBDatabase; keys: readonly string[] };
type Snapshot = {
  generation: number;
  enrollment: Enrollment;
  rows: (Row | null)[];
};
type Edit = {
  token: string;
  ref: PositionRef;
  action: Action;
  guard: Guard;
  receipt?: string;
};
class Contention extends Error {}

/** Retry only a lost generation comparison, including its enrollment checks.
 * @param action - Complete operation against a fresh checkpoint.
 * @returns Operation result after a successful comparison.
 */
async function retry<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt < attempts; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (!(error instanceof Contention)) throw error;
    }
  }
  return action();
}

/** Reject work from a revoked or foreign enrollment before reading its rows.
 * @param enrollment - Verified durable enrollment.
 * @param token - Consent captured independently by the initiating caller.
 */
function requireToken(enrollment: Enrollment, token: string) {
  if (typeof token !== "string" || enrollment.token !== token)
    throw Error(stale);
}

/** Read only selected positions, together with their current enrollment.
 * @param scope - Namespace isolated by account, library and device.
 * @param select - References to read after checking enrollment.
 * @param guard - Optional fence for guarded edits.
 * @returns Consistent snapshot suitable for CAS or projection.
 */
async function readSnapshot(
  scope: Scope,
  select: (enrollment: Enrollment) => PositionRef[],
  guard?: Guard,
): Promise<Snapshot> {
  const { generation, enrollment } = await readEnrollment(scope, guard);
  const refs = select(enrollment);
  if (refs.length === 0 || enrollment.token === null)
    return { generation, enrollment, rows: [] };
  guard?.();
  const saved = await readCheckpoint(scope.db, scope.keys, refs.map(rowKey));
  guard?.();
  if (saved.generation !== generation) throw new Contention(contender);
  const rows = refs.map((ref, index) =>
    reopen(ref, saved.values[index], enrollment),
  );
  return { generation, enrollment, rows };
}

/** Publish rows and metadata together at the generation that supplied their authority.
 * @param scope - Namespace selected when opening the store.
 * @param generation - Checkpoint generation used to prepare this change.
 * @param change - Exact writes and synchronous live-view fence.
 * @param change.enrollment - Resulting consent and pending index.
 * @param change.rows - Changed opaque state envelopes.
 * @param change.guard - Caller fence checked inside the write transaction.
 */
async function publish(
  scope: Scope,
  generation: number,
  change: { enrollment: Enrollment; rows: [string, unknown][]; guard: Guard },
) {
  const fence = { passed: false };
  try {
    await commitRows(scope.db, scope.keys, {
      expected: generation,
      rows: [
        ...change.rows,
        [enrollmentKey, packEnrollment(change.enrollment)],
      ],
      guard: () => {
        change.guard();
        fence.passed = true;
      },
    });
  } catch (error) {
    if (fence.passed && error instanceof Error && error.message === contender)
      throw new Contention(contender);
    throw error;
  }
}

/** Create an empty enrollment or return the active consent observed at the checkpoint.
 * @param scope - Pinned storage namespace.
 * @param request - Explicit opt-in and current selection fence.
 * @param request.guard - Synchronous availability and ownership fence.
 * @param request.proposed - Fresh single-use UUID generated for this opt-in, never a previous token.
 * @param request.selected - Reports the actual durable token before the caller's adoption readback.
 * @returns Explicit enrollment identity.
 */
async function enable(
  scope: Scope,
  request: {
    guard: Guard;
    proposed?: string | undefined;
    selected?: ((token: string) => void) | undefined;
  },
) {
  const { guard, proposed, selected } = request;
  const token = proposed === undefined ? crypto.randomUUID() : proposed;
  if (!isToken(token)) throw Error("Invalid reading position enrollment");
  let attempted = false;
  return retry(async () => {
    const { generation, enrollment } = await readEnrollment(scope, guard);
    if (enrollment.token !== null) {
      selected?.(enrollment.token);
      return enrollment.token;
    }
    if (attempted) throw Error(stale);
    attempted = true;
    await publish(scope, generation, {
      enrollment: { ...disabled(), token },
      rows: [],
      guard,
    });
    selected?.(token);
    return token;
  });
}

/** Revoke the captured enrollment and drop all outstanding work atomically.
 * @param scope - Pinned storage namespace.
 * @param token - Enrollment being retired.
 * @param guard - Synchronous availability and ownership fence.
 */
async function disable(scope: Scope, token: string, guard: Guard) {
  await retry(async () => {
    const { generation, enrollment } = await readEnrollment(scope, guard);
    requireToken(enrollment, token);
    await publish(scope, generation, {
      enrollment: disabled(),
      rows: [],
      guard,
    });
  });
}

/** Return only the values needed to present an explicit position transition.
 * @param projection - Result from the validated reducer.
 * @returns Authoritative coordinate, projected coordinate and conflict flag.
 */
function position(projection: Projection) {
  const { revision, offset, value, conflict } = projection;
  return { revision, offset, value, conflict };
}

/** Apply an explicit action and its receipt only under the initiating enrollment.
 * @param scope - Pinned storage namespace.
 * @param edit - Exact document, transition and live ownership fence.
 * @returns Projection committed for this document.
 */
async function apply(scope: Scope, edit: Edit) {
  return retry(async () => {
    const { token, ref, action, guard, receipt } = edit;
    const { generation, enrollment, rows } = await readSnapshot(
      scope,
      (current) => {
        requireToken(current, token);
        return [ref];
      },
      guard,
    );
    const row = rows[0];
    if (receipt !== undefined && row?.receipt === receipt) {
      transition(ref, "null", action);
      return position(row.projection);
    }
    const projection = transition(ref, row?.projection.state ?? "null", action);
    const key = rowKey(ref);
    if (projection.pending === null) enrollment.pending.delete(key);
    else enrollment.pending.set(key, ref);
    const saved = {
      token,
      state: projection.state,
      receipt: receipt ?? row?.receipt ?? null,
    };
    await publish(scope, generation, {
      enrollment,
      rows: [[key, saved]],
      guard,
    });
    return position(projection);
  });
}

/** Read a bounded queue in first enqueue order with an optional exact preference.
 * @param enrollment - Checked durable queue.
 * @param limit - Validated positive batch size.
 * @param preferred - Optional independently selected current document.
 * @returns References for the rows to verify against the same generation.
 */
function selectPending(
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

/** Bind read-only operations to the selected replica.
 * @param scope - Stable namespace for this store.
 * @returns Metadata/projection view and frozen pending assignments.
 */
function readMethods(scope: Scope) {
  return {
    view: async (ref?: PositionRef) => {
      const pinned = ref === undefined ? undefined : checkedRef(ref);
      const { enrollment, rows } = await retry(() =>
        readSnapshot(scope, () => (pinned ? [pinned] : [])),
      );
      const row = rows[0];
      return {
        token: enrollment.token,
        waiting: enrollment.pending.size,
        revision: row?.projection.revision ?? 0,
        offset: row?.projection.offset ?? null,
        value: row?.projection.value ?? null,
        receipt: row?.receipt ?? null,
      };
    },
    pending: async (token: string, limit: number, preferred?: PositionRef) => {
      if (!Number.isInteger(limit) || limit < 1 || limit > batchSize)
        throw Error("Invalid reading position batch limit");
      const pinned =
        preferred === undefined ? undefined : checkedRef(preferred);
      const { rows } = await retry(() =>
        readSnapshot(scope, (enrollment) => {
          requireToken(enrollment, token);
          return selectPending(enrollment, limit, pinned);
        }),
      );
      return rows.map((row) => {
        if (!row?.projection.pending) throw Error(corrupt);
        return Object.freeze(row.projection.pending);
      });
    },
  };
}

/** Bind explicit actions to the selected replica and detach all caller data before awaiting.
 * @param scope - Stable namespace for this store.
 * @returns Guarded enrollment and position mutation operations.
 */
function writeMethods(scope: Scope) {
  return {
    enable: async (
      guard: Guard,
      proposed?: string,
      selected?: (token: string) => void,
    ) => enable(scope, { guard, proposed, selected }),
    revoke: (token: string) => revokePositionEnrollment(scope, token),
    disable: async (token: string, guard: Guard) =>
      disable(scope, token, guard),
    move: async (
      ...[token, ref, offset, guard, receipt]: [
        string,
        PositionRef,
        number,
        Guard,
        string?,
      ]
    ) =>
      apply(scope, {
        token,
        ref: checkedRef(ref),
        action: { kind: "move", offset: checkedOffset(offset) },
        guard,
        ...(receipt === undefined ? {} : { receipt: checkedReceipt(receipt) }),
      }),
    observe: async (
      ...[token, ref, entry, guard]: [string, PositionRef, PositionEntry, Guard]
    ) =>
      apply(scope, {
        token,
        ref: checkedRef(ref),
        action: { kind: "observe", entry: checkedEntry(entry) },
        guard,
      }),
    confirm: async (
      ...[token, assignment, entry, guard]: [
        string,
        PositionAssignment,
        PositionEntry,
        Guard,
      ]
    ) => {
      const pinned = checkedAssignment(assignment);
      const { item, generation, digest, length } = pinned;
      return apply(scope, {
        token,
        ref: checkedRef({ item, generation, digest, length }),
        action: { kind: "ack", assignment: pinned, entry: checkedEntry(entry) },
        guard,
      });
    },
  };
}

/** Open the independent and locally durable reading-position authority for one replica.
 * @param db - Authoritative IndexedDB connection.
 * @param binding - Confirmed replica identity pinned when opening the store.
 * @returns Offline projection, opt-in, queue and explicit transition operations.
 */
export function readingPositionStore(db: IDBDatabase, binding: Binding) {
  const scope = {
    db,
    keys: ["reading-positions-v1", ...confirmedScope(structuredClone(binding))],
  };
  return { ...readMethods(scope), ...writeMethods(scope) };
}
