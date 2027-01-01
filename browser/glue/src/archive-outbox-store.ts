import {
  SourceDigest,
  valid_replica,
  validate_article_choice,
  verify_article_retry,
} from "../../../target/browser-store/openpaper_browser";
import { confirmedScope, type Binding } from "./confirmed";
import { readCheckpoint } from "./storage";
import type { ArticleSummary } from "./resources";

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
export type ArchiveIntent = ArchiveChoice &
  Readonly<{
    operation: string;
    sequence: number;
  }>;
export type PendingArchive = ArchiveIntent & Readonly<{ bytes: Uint8Array }>;
const firstRevision = 1n;
const invalid = "Invalid pending archive or library checkpoint.";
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
 * @returns Image with its checked revision.
 */
function image(value: unknown): Image {
  const row = value as Partial<Image> | null;
  if (
    !row ||
    typeof row.revision !== "bigint" ||
    row.revision < firstRevision ||
    !(row.bytes instanceof Uint8Array) ||
    !row.bytes.length
  )
    throw Error(invalid);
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
  const keys = ["binding", "state", archiveKey];
  if (operation) keys.push("receipt/" + operation);
  const {
    generation,
    values: [raw, state, pending, collision],
  } = await readCheckpoint(db, view.scope, keys);
  view.check();
  if (typeof raw !== "string" || !valid_replica(view.scope[1] ?? "", raw))
    throw Error(invalid);
  const binding = JSON.parse(raw) as Binding;
  if (JSON.stringify(confirmedScope(binding)) !== view.identity)
    throw Error("Library selection changed.");
  return {
    scope: view.scope,
    check: view.check,
    generation,
    binding,
    pending,
    collision,
    state:
      state === undefined
        ? { revision: 0n, bytes: new Uint8Array() }
        : image(state),
  };
}

/** Check for any older outbox entry; the subsequent CAS covers intervening writes.
 * @param db - Authoritative database.
 * @param scope - Library namespace observed before the scan.
 * @returns Whether the library already has queued work.
 */
export async function hasPendingEdit(db: IDBDatabase, scope: string[]) {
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
 * @param intent - Pending article and explicit lifecycle or folder destination.
 * @returns Bounded Wasm selection tuple.
 */
export function intentJson(binding: Binding, intent: ArchiveIntent) {
  return JSON.stringify([
    binding,
    intent.items ?? intent.item,
    intent.target,
    intent.operation,
    intent.sequence,
  ]);
}

type RawChoice = { item?: unknown; items?: unknown; target?: unknown };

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
    !isMoveTarget(target)
  )
    throw Error(invalid);
  if ("item" in raw) {
    if ("items" in raw || typeof item !== "string" || !item)
      throw Error(invalid);
    return { item, target };
  }
  const maxArticles = 256;
  if (!Array.isArray(items) || items.length <= 1 || items.length > maxArticles)
    throw Error(invalid);
  const count = items.length;
  const copy: string[] = [];
  for (let index = 0; index < count; index++) {
    const id: unknown = items[index];
    if (!Object.hasOwn(items, index) || typeof id !== "string" || !id)
      throw Error(invalid);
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
): Promise<PendingArchive | undefined> {
  library.check();
  if (library.pending === undefined) return undefined;
  const intent = intentOf(library.pending);
  const {
    generation,
    values: [raw, saved],
  } = await readCheckpoint(db, library.scope, [
    "outbox/" + intent.operation,
    "receipt/" + intent.operation,
  ]);
  if (generation !== library.generation)
    throw Error("The pending library edit changed.");
  const outbox = raw as {
    bytes?: Uint8Array;
    hash?: string;
    destination?: Binding["remote"];
  } | null;
  const destination = outbox?.destination,
    remote = library.binding.remote;
  if (
    !(outbox?.bytes instanceof Uint8Array) ||
    destination?.server !== remote.server ||
    destination.account !== remote.account ||
    destination.library !== remote.library
  )
    throw Error(invalid);
  const receipt = image(saved);
  verify_article_retry(
    intentJson(library.binding, intent),
    library.state.revision,
    library.state.bytes,
    receipt.revision,
    receipt.bytes,
    outbox.bytes,
  );
  const digest = new SourceDigest();
  digest.update(outbox.bytes);
  if (digest.finish() !== outbox.hash) throw Error(invalid);
  library.check();
  return { ...intent, bytes: outbox.bytes };
}
