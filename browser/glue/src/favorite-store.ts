import { verify_favorites_reply } from "../../../target/browser-store/openpaper_browser";
import { confirmedScope, type Binding } from "./confirmed";
import { revokeEnrollment } from "./favorite-retirement";
import {
  batchLimit,
  disabled,
  isToken,
  prepare,
  publish,
  readEnrollment,
  readSnapshot,
  requireToken,
  retry,
  rowKey,
  type Action,
  type FavoriteAssignment,
  type FavoriteEntry,
  type FavoriteRef,
  type Guard,
  type Page,
  type Scope,
  type Snapshot,
} from "./favorite-store-records";

export type {
  FavoriteAssignment,
  FavoriteEntry,
  FavoriteRef,
} from "./favorite-store-records";
export class SupersededChoice extends Error {}

export type Authority = { revision: number; pending?: boolean | undefined };
type Edit = {
  ref: FavoriteRef;
  action: Action;
  intent?: string | undefined;
  replay?: boolean | undefined;
  observed?: Authority | undefined;
};
const pickRef = ({ item, generation }: FavoriteRef) => ({ item, generation });

/** Check the pinned page against the service wire contract before touching storage.
 * @param binding - Replica selected when creating the store.
 * @param page - Independently verified service page to apply.
 * @returns Normalized bounded page from the core.
 */
function checkedPage(binding: Binding, page: Page): Page {
  return JSON.parse(
    verify_favorites_reply(
      JSON.stringify(binding),
      JSON.stringify({ after: page.after }),
      new TextEncoder().encode(
        JSON.stringify({
          ...page,
          destination: binding.remote,
          epoch: binding.epoch,
        }),
      ),
    ),
  ) as Page;
}

/** Read the pinned enrollment and requested rows for a guarded CAS operation.
 * @param scope - Stable database and replica namespace.
 * @param request - Enrollment, affected identities and live-view guard.
 * @param request.token - Explicit opt-in generation for the proposed operation.
 * @param request.keys - Scoped row names to verify.
 * @param request.guard - Synchronous retirement fence.
 * @returns Current checked storage snapshot.
 */
async function guardedSnapshot(
  scope: Scope,
  request: { token: string; keys: readonly string[]; guard: Guard },
) {
  request.guard();
  const snapshot = await readSnapshot(scope, (enrollment) => {
    requireToken(enrollment, request.token);
    return request.keys;
  });
  request.guard();
  return snapshot;
}

/** Store explicit stars against a new enrollment or return the already active one.
 * @param scope - Stable database and replica namespace.
 * @param starred - Confirmed local true choices captured before the first read.
 * @param options - Current enable request and its live-view fence.
 * @param options.guard - Synchronous live-view fence.
 * @param options.token - Optional proposed token captured at the consent click.
 * @param options.selected - Immediately report the actual generation selected by this enrollment.
 * @returns Opt-in generation token.
 */
async function enroll(
  scope: Scope,
  starred: readonly FavoriteRef[],
  options: {
    guard: Guard;
    token?: string | undefined;
    selected?: ((token: string) => void) | undefined;
  },
) {
  const { guard } = options;
  let attempted = false;
  return retry(async () => {
    guard();
    const { generation, enrollment } = await readEnrollment(scope);
    guard();
    if (enrollment.token !== null) {
      options.selected?.(enrollment.token);
      return enrollment.token;
    }
    if (attempted) throw Error("Favorites enrollment changed during opt-in");
    attempted = true;
    const token = options.token ?? crypto.randomUUID();
    if (!isToken(token)) throw Error("Invalid Favorites enrollment");
    const snapshot: Snapshot = {
      generation,
      enrollment: { ...disabled(), token },
      rows: new Map(),
      assignments: [],
    };
    const unique = new Map(starred.map((ref) => [rowKey(ref), ref]));
    const edits = [...unique.values()].map((ref): Edit => ({
      ref,
      action: { kind: "choose", favorite: true },
    }));
    const change = prepare(snapshot, edits);
    await publish(scope, snapshot, { ...change, guard });
    options.selected?.(token);
    return token;
  });
}

/** Apply a row transition or received page under the current enrollment and guard.
 * @param scope - Pinned replica namespace and database.
 * @param request - Selected enrollment and prepared actions.
 * @param request.token - Opt-in generation captured for this operation.
 * @param request.edits - Affected identities and transitions; all must succeed.
 * @param request.guard - Retirement fence checked on reads and writes.
 * @param request.page - Optional checked page whose cursor must match the snapshot.
 */
async function apply(
  scope: Scope,
  request: { token: string; edits: readonly Edit[]; guard: Guard; page?: Page },
) {
  const { token, edits, guard, page } = request;
  const keys = edits.map(({ ref }) => rowKey(ref));
  await retry(async () => {
    const snapshot = await guardedSnapshot(scope, { token, keys, guard });
    if (page && page.after !== snapshot.enrollment.after)
      throw Error("Stale Favorites page");
    if (edits.length === 0) return;
    for (const edit of edits) checkAuthority(snapshot, edit);
    const change = prepare(snapshot, edits, page?.entries.at(-1)?.revision);
    if (!change.rows.length && !page) return;
    await publish(scope, snapshot, { ...change, guard });
  });
}

/** Open the replica's independent, locally durable Favorites preference store.
 * @param db - Authoritative IndexedDB connection.
 * @param binding - Confirmed replica identity captured by the caller.
 * @returns Offline view, opt-in, queue, acknowledgement and feed operations.
 */
export function favoriteStore(db: IDBDatabase, binding: Binding) {
  const pinned = structuredClone(binding);
  const scope = { db, keys: ["favorites-v1", ...confirmedScope(pinned)] };
  return { ...readMethods(scope), ...writeMethods(scope, pinned) };
}

/** Bind read operations to a single immutable replica namespace.
 * @param scope - Independent Favorites row namespace.
 * @returns View and bounded assignment reads.
 */
function readMethods(scope: Scope) {
  const viewWithIntents = async (refs: readonly FavoriteRef[]) => {
    const keys = refs.map(rowKey);
    const { enrollment, rows } = await retry(() =>
      readSnapshot(scope, () => keys),
    );
    return {
      token: enrollment.token,
      after: enrollment.after,
      waiting: enrollment.pending.length,
      localOnly: !!enrollment.localOnly,
      values: keys.map((key) => rows.get(key)?.value ?? null),
      authority: (ref: FavoriteRef): Authority => {
        const row = rows.get(rowKey(ref));
        return {
          revision: row?.revision ?? 0,
          pending:
            row?.pending?.expected_revision === row?.revision
              ? row?.pending?.favorite
              : undefined,
        };
      },
      receipts: keys.map((key) => rows.get(key)?.intent ?? null),
    };
  };
  return {
    view: async (refs: readonly FavoriteRef[]) => {
      const { token, after, waiting, values } = await viewWithIntents(refs);
      return { token, after, waiting, values };
    },
    viewWithIntents,
    pending: async (token: string, limit: number) => {
      const bounded = batchLimit(limit);
      const { assignments } = await retry(() =>
        readSnapshot(scope, (enrollment) => {
          requireToken(enrollment, token);
          return enrollment.pending.slice(0, bounded);
        }),
      );
      return assignments;
    },
  };
}

/** Bind mutation operations to one immutable replica namespace.
 * @param scope - Independent Favorites row namespace.
 * @param binding - Selected feed identity used to check received pages.
 * @returns Operations whose asynchronous retries cannot switch enrollment or replica.
 */
function writeMethods(scope: Scope, binding: Binding) {
  return {
    enable: async (
      ...[starred, guard, token, selected]: [
        readonly FavoriteRef[],
        Guard,
        string?,
        ((token: string) => void)?,
      ]
    ) => enroll(scope, structuredClone(starred), { guard, token, selected }),
    disable: async (token: string, guard: Guard) => retire(scope, token, guard),
    revoke: (token: string) => revokeEnrollment(scope, token),
    choose: async (...choice: LocalChoice) => applyChoice(scope, choice),
    confirm: async (
      ...[token, assignment, entry, guard]: [
        token: string,
        assignment: FavoriteAssignment,
        entry: FavoriteEntry | "obsolete",
        guard: Guard,
      ]
    ) =>
      apply(scope, {
        token,
        edits: [
          {
            ref: pickRef(assignment),
            action:
              entry === "obsolete"
                ? { kind: "obsolete", assignment: structuredClone(assignment) }
                : {
                    kind: "ack",
                    assignment: structuredClone(assignment),
                    entry: structuredClone(entry),
                  },
          },
        ],
        guard,
      }),
    receive: async (token: string, page: Page, guard: Guard) => {
      const checked = checkedPage(binding, structuredClone(page));
      const edits = checked.entries.map((entry): Edit => ({
        ref: pickRef(entry),
        action: { kind: "observe", entry },
      }));
      await apply(scope, { token, edits, page: checked, guard });
    },
  };
}

type LocalChoice = [
  token: string,
  ref: FavoriteRef,
  favorite: boolean,
  guard: Guard,
  intent?: string,
  replay?: boolean,
  observed?: Authority,
];

/** Submit an exact user choice to the durable state machine.
 * @param scope - Independent replica namespace.
 * @param choice - Selected enrollment, item, preference and optional recovery receipt.
 */
async function applyChoice(scope: Scope, choice: LocalChoice) {
  const [token, ref, favorite, guard, intent, replay, observed] = choice;
  await apply(scope, {
    token,
    edits: [
      {
        ref: structuredClone(ref),
        action: { kind: "choose", favorite },
        intent,
        replay,
        observed: structuredClone(observed),
      },
    ],
    guard,
  });
}

/** Revoke the enrollment and its pending work with the same CAS fence as writes.
 * @param scope - Independent replica namespace.
 * @param token - Previously active generation that is being revoked.
 * @param guard - Retirement fence for the initiating view.
 */
async function retire(scope: Scope, token: string, guard: Guard) {
  await retry(async () => {
    const snapshot = await guardedSnapshot(scope, { token, keys: [], guard });
    await publish(scope, snapshot, { rows: [], enrollment: disabled(), guard });
  });
}

/** Keep a live reversal of a just-acknowledged assignment while rejecting stale recovery.
 * @param snapshot - Row state on this attempt to commit a local choice.
 * @param edit - Original tap with its displayed authority and any pending assignment.
 */
function checkAuthority(snapshot: Snapshot, edit: Edit) {
  const { ref, observed, action } = edit;
  if (!observed) return;
  const current = snapshot.rows.get(rowKey(ref));
  if (observed.revision === (current?.revision ?? 0)) return;
  if (
    current?.accepted === observed.revision &&
    current.value === observed.pending &&
    action.kind === "choose" &&
    action.favorite !== current.value
  )
    return;
  throw new SupersededChoice();
}
