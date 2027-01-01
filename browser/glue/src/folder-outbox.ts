import {
  archiveLibrary,
  readVerified,
  selection,
} from "./archive-outbox-store";
import type { Binding } from "./confirmed";
import { commitRows, readCheckpoint } from "./storage";
import {
  folderBatchSize,
  folderKeys,
  verifyFolder,
  type PendingFolder,
  type FolderOutcome,
} from "./folder-outbox-rows";

export type { PendingFolder, FolderOutcome } from "./folder-outbox-rows";
const changed = "The pending library edit changed.";
type Library = Awaited<ReturnType<typeof archiveLibrary>>;
type Confirmation = { operation: string; replyBytes: Uint8Array };
type Head = { pending: PendingFolder; outcome?: FolderOutcome };
type Scan = {
  sequences: Set<number>;
  first: Head | undefined;
  reserved: string | undefined;
  confirmation: Confirmation | undefined;
};

/** Verify one batch of folder frames and receipts from the same library generation.
 * @param db - Authoritative store.
 * @param library - Current optimistic state.
 * @param batch - Row keys in storage order and accumulated verified sequences.
 * @param batch.keys - Complete outbox keys for the current batch.
 * @param batch.scan - Ordered-operation evidence across batches.
 */
async function inspectBatch(
  db: IDBDatabase,
  library: Library,
  batch: { keys: string[]; scan: Scan },
) {
  const { keys, scan } = batch;
  const operations = keys
    .map((key) => key.slice("outbox/".length))
    .filter((op) => op !== scan.reserved);
  const records = operations.flatMap((op) => ["outbox/" + op, "receipt/" + op]);
  const { generation, values } = await readCheckpoint(
    db,
    library.scope,
    records,
  );
  library.check();
  if (generation !== library.generation) throw Error(changed);
  let index = 0;
  for (const operation of operations) {
    const raw = values[index++],
      receipt = values[index++];
    const evidence = verifyFolder(
      library,
      { operation, raw, receipt },
      scan.confirmation?.operation === operation
        ? scan.confirmation.replyBytes
        : undefined,
    );
    const { sequence } = evidence.pending;
    if (scan.sequences.has(sequence))
      throw Error("Duplicate pending device sequence.");
    scan.sequences.add(sequence);
    if (!scan.first || sequence < scan.first.pending.sequence)
      scan.first = evidence;
  }
}

/** Locate the lowest verified device sequence without assuming UUID ordering.
 * @param db - Authoritative browser database.
 * @param library - Independently validated selected library and view fence.
 * @param confirmation - Optional reply for the originally selected pending operation.
 * @returns The leading V2 reservation or V1 folder, after checking the complete queue.
 */
export async function orderedHead(
  db: IDBDatabase,
  library: Library,
  confirmation?: Confirmation,
) {
  const edit = await readVerified(db, library);
  const scan: Scan = {
    first: undefined,
    sequences: new Set(),
    reserved: edit?.operation,
    confirmation,
  };
  if (edit) scan.sequences.add(edit.sequence);
  let after: string | undefined;
  for (;;) {
    const keys = await folderKeys(db, library.scope, after);
    await inspectBatch(db, library, { keys, scan });
    after = keys.at(-1);
    if (!after || keys.length < folderBatchSize) break;
  }
  library.check();
  const first = scan.first;
  if (!first && !edit) return {};
  const lowest = library.binding.last_sequence - scan.sequences.size + 1;
  if (
    edit &&
    edit.sequence === lowest &&
    (!first || first.pending.sequence > lowest)
  )
    return { edit };
  if (edit || first?.pending.sequence !== lowest)
    throw Error("Library outbox has a device sequence gap.");
  return { folder: first };
}

/** Read a verified original V1 request for the oldest pending folder operation.
 * @param db - Authoritative browser store.
 * @param binding - Independently selected local and remote replica.
 * @param guard - Synchronous view and session check, also required immediately before fetch.
 * @returns Original detached bytes, or undefined when no folder is eligible.
 */
export async function readPendingFolder(
  db: IDBDatabase,
  binding: Binding,
  guard: () => void,
): Promise<PendingFolder | undefined> {
  const view = selection(binding, guard);
  const library = await archiveLibrary(db, view);
  const { folder: first } = await orderedHead(db, library);
  view.check();
  return first?.pending;
}

type ConfirmAction = Confirmation & { guard: () => void };
/** Confirm the original operation and remove only its verified raw V1 outbox entry.
 * @param db - Authoritative browser store.
 * @param binding - Selected local library and current authenticated device.
 * @param action - Originally selected operation, HTTP 200 body and live view guard.
 * @returns Verified successful terminal result.
 */
export async function confirmFolder(
  db: IDBDatabase,
  binding: Binding,
  action: ConfirmAction,
): Promise<FolderOutcome> {
  const { operation, guard } = action;
  const view = selection(binding, guard);
  const limit = 4096;
  if (action.replyBytes.length > limit)
    throw Error("Oversized folder mutation outcome.");
  const replyBytes = new Uint8Array(action.replyBytes);
  const library = await archiveLibrary(db, view);
  const { folder: first } = await orderedHead(db, library, {
    operation,
    replyBytes,
  });
  if (!first?.outcome || first.pending.operation !== operation)
    throw Error(changed);
  await commitRows(db, library.scope, {
    expected: library.generation,
    rows: [],
    remove: ["outbox/" + operation],
    guard: view.check,
  });
  view.check();
  return first.outcome;
}
