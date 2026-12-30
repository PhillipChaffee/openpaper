import { confirmedScope, type Binding } from "./confirmed";
import type { readingPositionStore } from "./reading-position-store";
import {
  checkedMovement,
  checkedReceipt,
  checkedRef,
  indexKey,
  type Movement,
} from "./reading-position-store-records";
import type { PositionRef } from "./reading-position-transport";

const prefix = "openpaper:reading-position-movement:1:";
const markerLimit = 4096;
const markerFields = 4;
type Store = ReturnType<typeof readingPositionStore>;
type Selection = { token: string; ref: PositionRef; guard: () => void };
type RecordRequest = Selection & { offset: number; revision: number };
type RecoverRequest = Selection & { current: () => number };
class Superseded extends Error {}

/** Pin the selected article independently of the persisted movement marker.
 * @param scope - Confirmed replica identity captured by this journal.
 * @param request - Consent and document selected by the reader.
 * @returns Detached selection and a key containing only opaque identifiers.
 */
function select(scope: string[], request: Selection) {
  const token = checkedReceipt(request.token);
  const ref = checkedRef(request.ref);
  const key = prefix + JSON.stringify([scope, token, indexKey(ref)]);
  return { key, ref, token };
}

/** Copy the single synchronous backup without treating unavailable storage as an empty marker.
 * @param key - Exact movement preference selected independently of its value.
 * @returns Encoded marker, null for absence or undefined if access is unavailable.
 */
function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

/** Write one bounded marker before attempting the asynchronous database transition.
 * @param key - Exact movement preference selected independently of its value.
 * @param raw - Encoded receipt and scalar coordinate.
 * @returns Whether the synchronous backup was stored.
 */
function stage(key: string, raw: string) {
  if (raw.length > markerLimit) return false;
  try {
    localStorage.setItem(key, raw);
    return true;
  } catch {
    return false;
  }
}

/** Decode only this marker's canonical field set and validate the scalar with the reducer.
 * @param selected - Independently pinned document and its scoped preference key.
 * @param selected.key - Exact scoped name for this document's movement.
 * @param selected.ref - Independently selected reference used to validate offsets.
 * @param raw - Potentially corrupt synchronous preference value.
 * @returns A validated movement, or undefined when it cannot be used.
 */
function decode(selected: { key: string; ref: PositionRef }, raw: string) {
  if (raw.length > markerLimit) return undefined;
  try {
    const fields: unknown = JSON.parse(raw);
    if (
      !Array.isArray(fields) ||
      fields.length !== markerFields ||
      fields[0] !== selected.key
    )
      return undefined;
    const [key, receipt, revision, offset] = fields as unknown[];
    const movement = checkedMovement(selected.ref, {
      receipt,
      revision,
      offset,
    });
    if (
      JSON.stringify([
        key,
        movement.receipt,
        movement.revision,
        movement.offset,
      ]) !== raw
    )
      return undefined;
    return movement;
  } catch {
    return undefined;
  }
}

/** Turn a retired caller's synchronous view fence into a superseded transition.
 * @param guard - Active ownership check captured by the initiating reader.
 */
function check(guard: () => void) {
  try {
    guard();
  } catch {
    throw new Superseded();
  }
}

/** Keep async write failures observable to their callers without poisoning later attempts.
 * @returns Serial write boundary and a scheduler preserving each result.
 */
function serial() {
  let tail = Promise.resolve();
  const enqueue = (task: () => Promise<boolean>) => {
    const result = tail.then(task).catch((error: unknown) => {
      if (error instanceof Superseded) return false;
      throw error;
    });
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  return { enqueue, settled: () => tail };
}

type Context = {
  scope: string[];
  store: Store;
  pending: Map<string, string>;
  enqueue: ReturnType<typeof serial>["enqueue"];
};

/** Recover an interrupted exact marker only while the reader and checkpoint still match.
 * @param context - Pinned store, serial scheduler and local replacements.
 * @param request - Independently selected document, enrollment and live bookmark.
 * @returns Whether a new movement receipt was durably accepted.
 */
async function recover(context: Context, request: RecoverRequest) {
  const { scope, store, pending, enqueue } = context;
  let selected: ReturnType<typeof select>;
  try {
    selected = select(scope, request);
  } catch {
    return false;
  }
  const { key, ref, token } = selected;
  const raw = read(key);
  if (typeof raw !== "string") return false;
  const movement: Movement | undefined = decode(selected, raw);
  if (!movement) return false;
  const { guard, current } = request;
  const fence = () => {
    check(() => {
      guard();
      if (!Object.is(current(), movement.offset)) throw new Superseded();
      guard();
    });
    if (
      read(key) !== raw ||
      (pending.has(key) && pending.get(key) !== movement.receipt)
    )
      throw new Superseded();
  };
  return enqueue(() =>
    store.journalMove({
      ...movement,
      ref,
      token,
      guard: fence,
      recovering: true,
    }),
  );
}

/** Protect the last deliberate position across an interruption before its database commit.
 * The marker remains bounded to this enrollment and document; retaining it avoids
 * deleting a sibling tab's replacement. The database decides whether it was consumed.
 * @param binding - Independently selected confirmed replica.
 * @param store - Exact replica's database movement authority.
 * @returns Explicit movement recording, exact recovery and a serial write boundary.
 */
export function positionJournal(binding: Binding, store: Store) {
  const scope = confirmedScope(binding);
  const { enqueue, settled } = serial();
  const pending = new Map<string, string>();
  const record = async (request: RecordRequest) => {
    try {
      check(request.guard);
    } catch {
      return false;
    }
    const { key, ref, token } = select(scope, request);
    const { offset, revision, guard } = request;
    const receipt = crypto.randomUUID();
    const movement = checkedMovement(ref, { receipt, revision, offset });
    const raw = JSON.stringify([key, receipt, revision, offset]);
    const backed = stage(key, raw);
    const prior = backed ? raw : read(key);
    // A failed replacement must retire any older readable backup in the same write.
    const retirement =
      !backed && prior !== null
        ? {
            retiredReceipt:
              typeof prior === "string"
                ? (decode({ key, ref }, prior)?.receipt ?? null)
                : null,
          }
        : {};
    pending.set(key, receipt);
    const fence = () => {
      check(guard);
      if (pending.get(key) !== receipt) throw new Superseded();
      const saved = read(key);
      if (prior !== undefined && saved !== undefined && saved !== prior)
        throw new Superseded();
    };
    return enqueue(() =>
      store
        .journalMove({
          ...movement,
          ...retirement,
          ref,
          token,
          guard: fence,
          recovering: false,
        })
        .finally(() => {
          if (pending.get(key) === receipt) pending.delete(key);
        }),
    );
  };
  return {
    record,
    recover: (request: RecoverRequest) =>
      recover({ scope, store, pending, enqueue }, request),
    settled,
  };
}
