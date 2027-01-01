import {
  SourceDigest,
  valid_replica,
  validate_article_choice,
  verify_article_retry,
  verify_order_retry,
  verify_tag_retry,
} from "../../../target/browser-store/openpaper_browser";
import { confirmedScope, type Binding } from "./confirmed";
import { expectedJson, orderIntent, orderJson, orderKey } from "./order-intent";
import { readCheckpoint } from "./storage";
import type { ArticleSummary } from "./resources";
import { tagKey, tagIntent, type TagIntent } from "./tag-intent";

export const archiveKey = "pending-archive";
type MoveTarget = "Root" | `folder:${string}`;

/** Narrow the target discriminator. Wasm checks the canonical ID and receipt.
 * @param value - Candidate stored or selected destination.
 * @returns Whether this is a placement rather than a lifecycle transition.
 */
export function isMoveTarget(value: unknown): value is MoveTarget {
  return (
    value === "Root" ||
    (typeof value === "string" && value.startsWith("folder:"))
  );
}
export type ArchiveTarget = "Inbox" | "Archived" | "Trashed" | MoveTarget;
export type ArchiveChoice = (
  | Readonly<{ item: string; items?: never }>
  | Readonly<{ items: readonly string[]; item?: never }>
) &
  Readonly<{ target: ArchiveTarget }>;
type DisplayedArticle = Pick<
  ArticleSummary,
  "id" | "generation" | "lifecycle" | "folder"
>;
export type ArchiveSelection = ArchiveChoice &
  Readonly<{ displayed?: readonly DisplayedArticle[] | undefined }>;

/** The selected rows no longer describe the verified local articles. */
export class StaleArticleSelection extends Error {
  constructor() {
    super(
      "Article selection changed. Download articles and select them again.",
    );
  }
}
type ArchiveIntent = ArchiveChoice &
  Readonly<{
    operation: string;
    sequence: number;
  }>;
export type PendingArchive = ArchiveIntent & Readonly<{ bytes: Uint8Array }>;
const firstRevision = 1n;
const revisionBits = 64;
// Bound stored values before Wasm copies them, using the Rust wire and image limits.
const maxBinding = 4096;
const maxPost = 1_048_576;
const maxReceipt = 3_145_728;
const maxState = 67_108_864;
const invalid = "Invalid pending edit or library checkpoint.";
type Image = { revision: bigint; bytes: Uint8Array };

/** Pin immutable identity while letting another operation advance the device sequence.
 * @param binding - Original selection.
 * @param guard - Caller-owned view and session fence.
 * @returns Identity, storage namespace, and live guard.
 */
export function selection(binding: Binding, guard: () => void) {
  const identity = JSON.stringify(confirmedScope(binding));
  const scope = ["library", binding.local];
  const check = () => {
    guard();
    if (JSON.stringify(confirmedScope(binding)) !== identity)
      throw Error("Library selection changed.");
  };
  check();
  return { scope, identity, check };
}

/** Read independently versioned state or receipt bytes.
 * @param value - IndexedDB row.
 * @param limit - Maximum Rust image size before copying into Wasm.
 * @param message - Context for invalid images.
 * @returns Image with its checked revision.
 */
function image(value: unknown, limit: number, message = invalid): Image {
  const row = value as Partial<Image> | null;
  if (
    !row ||
    typeof row.revision !== "bigint" ||
    row.revision < firstRevision ||
    !(row.bytes instanceof Uint8Array) ||
    row.bytes.length > limit ||
    !row.bytes.length
  )
    throw Error(message);
  if (BigInt.asUintN(revisionBits, row.revision) !== row.revision)
    throw Error("Invalid stored revision.");
  return { revision: row.revision, bytes: row.bytes };
}

/** Read the live binding, optimistic state, intent and optional receipt collision at one generation.
 * @param db - Authoritative database.
 * @param view - Caller-selected scoped identity and fence.
 * @param operation - New proposed operation whose receipt must be absent.
 * @returns Live library snapshot.
 */
export async function archiveLibrary(
  db: IDBDatabase,
  view: ReturnType<typeof selection>,
  operation?: string,
) {
  const keys = ["binding", "state", archiveKey, tagKey, orderKey];
  if (operation) keys.push("receipt/" + operation);
  const {
    generation,
    values: [raw, state, archive, tag, order, collision],
  } = await readCheckpoint(db, view.scope, keys, undefined, true);
  view.check();
  if (
    typeof raw !== "string" ||
    raw.length > maxBinding ||
    !valid_replica(view.scope[1] ?? "", raw)
  )
    throw Error(invalid);
  const binding = JSON.parse(raw) as Binding;
  if (JSON.stringify(confirmedScope(binding)) !== view.identity)
    throw Error("Library selection changed.");
  return {
    scope: view.scope,
    check: view.check,
    generation,
    binding,
    markers: [
      { raw: archive, decode: intentOf },
      { raw: tag, decode: tagIntent },
      { raw: order, decode: orderIntent },
    ].filter((marker) => marker.raw !== undefined),
    collision,
    state:
      state === undefined
        ? { revision: 0n, bytes: new Uint8Array() }
        : image(state, maxState),
  };
}

/** Check for any older outbox entry; the subsequent CAS covers intervening writes.
 * @param db - Authoritative database.
 * @param library - Marker snapshot and library namespace observed before the scan.
 * @returns Whether the library already has queued work.
 */
export async function hasPendingEdit(
  db: IDBDatabase,
  library: Awaited<ReturnType<typeof archiveLibrary>>,
) {
  if (library.markers.length) return true;
  const { scope } = library;
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction("rows");
    const req = tx
      .objectStore("rows")
      .getKey(
        IDBKeyRange.bound(
          [...scope, "outbox/"],
          [...scope, "outbox0"],
          false,
          true,
        ),
      );
    tx.oncomplete = () => {
      resolve(req.result !== undefined);
    };
    tx.onabort = () => {
      reject(tx.error ?? Error("Could not inspect the library outbox."));
    };
  });
}

/** Encode independently verified selection and immutable operation for Wasm.
 * @param binding - Live binding with its current shared sequence.
 * @param intent - Reserved tag or article action with its original operation and sequence.
 * @returns Bounded Wasm selection tuple.
 */
export function intentJson(
  binding: Binding,
  intent: ArchiveIntent | TagIntent,
) {
  if ("command" in intent)
    return JSON.stringify([
      binding,
      intent.command,
      intent.operation,
      intent.sequence,
    ]);
  return JSON.stringify([
    binding,
    intent.items ?? intent.item,
    intent.target,
    intent.operation,
    intent.sequence,
  ]);
}

type RawChoice = { item?: unknown; items?: unknown; target?: unknown };

/** Bound identifiers before serialization. Wasm checks the exact typed UUID.
 * @param value - Caller selection or untrusted marker field.
 * @returns Whether a primitive identifier fits the input bound.
 */
function boundedId(value: unknown): value is string {
  const maxId = 64;
  return typeof value === "string" && value.length > 0 && value.length <= maxId;
}

/** Copy the exact selection before yielding to a session or database read.
 * @param raw - A caller action or an untrusted IndexedDB marker.
 * @returns A single item or a dense, ordered copy for the Wasm verifier.
 */
function copyChoice(raw: RawChoice): ArchiveChoice {
  const { item, items, target } = raw;
  if (
    target !== "Inbox" &&
    target !== "Archived" &&
    target !== "Trashed" &&
    (!isMoveTarget(target) || !boundedId(target))
  )
    throw Error(invalid);
  if ("item" in raw) {
    if ("items" in raw || !boundedId(item)) throw Error(invalid);
    return { item, target };
  }
  const maxArticles = 256;
  if (!Array.isArray(items) || items.length <= 1 || items.length > maxArticles)
    throw Error(invalid);
  const count = items.length;
  const copy: string[] = [];
  for (let index = 0; index < count; index++) {
    const id: unknown = items[index];
    if (!Object.hasOwn(items, index) || !boundedId(id)) throw Error(invalid);
    copy.push(id);
  }
  return { items: copy, target };
}

/** Bind a checked copy of the displayed choice to its optional retry operation.
 * @param raw - Selected identities and destination before any asynchronous work.
 * @param operation - Original operation for a retry or a recovered marker.
 * @returns The independent selection that passed the Rust domain parsers.
 */
export function archiveChoice(
  raw: RawChoice,
  operation?: string,
): ArchiveChoice {
  if (operation !== undefined && !boundedId(operation)) throw Error(invalid);
  const choice = copyChoice(raw);
  validate_article_choice(
    JSON.stringify([
      choice.items ?? choice.item,
      choice.target,
      operation ?? null,
    ]),
  );
  return choice;
}

/** Read validated pending identity fields.
 * @param raw - Stored archive marker.
 * @returns A fresh immutable-intent value.
 */
function intentOf(raw: unknown): ArchiveIntent {
  const data = raw as Partial<ArchiveIntent> | null;
  if (
    !data ||
    typeof data.operation !== "string" ||
    typeof data.sequence !== "number" ||
    !Number.isSafeInteger(data.sequence)
  )
    throw Error(invalid);
  return {
    ...archiveChoice(data, data.operation),
    operation: data.operation,
    sequence: data.sequence,
  };
}

/** Verify a receipt, outbox wrapper and saved header from the same library generation.
 * @param db - Authoritative database.
 * @param library - Independently validated live library snapshot.
 * @returns Frozen request verified with its matching local receipt.
 */
export async function readVerified(
  db: IDBDatabase,
  library: Awaited<ReturnType<typeof archiveLibrary>>,
) {
  library.check();
  const [marker] = library.markers;
  if (!marker) return undefined;
  if (library.markers.length > 1) throw Error(invalid);
  const intent = marker.decode(marker.raw);
  const {
    generation,
    values: [raw, saved],
  } = await readCheckpoint(db, library.scope, [
    "outbox/" + intent.operation,
    "receipt/" + intent.operation,
  ]);
  if (generation !== library.generation)
    throw Error("The pending library edit changed.");
  const { bytes, receipt } = frozenRows(
    library.binding,
    { raw, receipt: saved },
    invalid,
  );
  const proof = [
    library.state.revision,
    library.state.bytes,
    receipt.revision,
    receipt.bytes,
    bytes,
  ] as const;
  if ("expected" in intent)
    verify_order_retry(
      orderJson(library.binding, intent),
      expectedJson(intent.expected),
      ...proof,
    );
  else {
    const verify =
      "command" in intent ? verify_tag_retry : verify_article_retry;
    verify(intentJson(library.binding, intent), ...proof);
  }
  library.check();
  return { ...intent, bytes };
}

type StoredRows = { raw: unknown; receipt: unknown };

/** Check the destination, digest and bounded images before protocol verification.
 * @param binding - Selected live device.
 * @param stored - Outbox entry and local receipt for the same operation.
 * @param message - Context for invalid stored values.
 * @returns Detached bytes and receipt for the operation-specific Wasm verifier.
 */
export function frozenRows(
  binding: Binding,
  stored: StoredRows,
  message: string,
) {
  const outbox = stored.raw as {
    bytes?: Uint8Array;
    hash?: string;
    destination?: Binding["remote"];
  } | null;
  const destination = outbox?.destination,
    remote = binding.remote;
  if (
    !(outbox?.bytes instanceof Uint8Array) ||
    outbox.bytes.length > maxPost ||
    destination?.server !== remote.server ||
    destination.account !== remote.account ||
    destination.library !== remote.library
  )
    throw Error(message);
  const receipt = image(stored.receipt, maxReceipt, message);

  const digest = new SourceDigest();
  digest.update(outbox.bytes);
  if (digest.finish() !== outbox.hash) throw Error(message);
  return { bytes: outbox.bytes, receipt };
}
