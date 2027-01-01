import {
  reserve_article_edit,
  validate_article_outcome,
  validate_article_group_outcome,
} from "../../../target/browser-store/openpaper_browser";
import { commitRows } from "./storage";
import { resourceCheckpoint, resourceSnapshot } from "./resources";
import type { Binding } from "./confirmed";
import {
  archiveChoice,
  archiveKey,
  archiveLibrary,
  hasPendingEdit,
  readVerified,
  selection,
  intentJson,
  type ArchiveIntent,
  type ArchiveChoice,
  type ArchiveSelection,
  StaleArticleSelection,
  type PendingArchive,
} from "./archive-outbox-store";

export type { ArchiveTarget, PendingArchive } from "./archive-outbox-store";
/** A previously queued library change must be delivered first. */
export class PendingLibraryEdit extends Error {
  constructor() {
    super("Resolve the existing library edit before changing an article.");
  }
}
type StageAction = ArchiveSelection & { guard: () => void };
type ConfirmAction = {
  operation: string;
  replyBytes: Uint8Array;
  guard: () => void;
};

export type ArchiveOutcome =
  "Accepted" | "NoOp" | "RejectedInvalidState" | "RejectedDeleted";

/** Recover the verified frozen request only for the current reader selection.
 * @param db - Authoritative browser store.
 * @param binding - Independently selected library and device.
 * @param guard - Throws when the initiating view or session is no longer active.
 * @returns Verified pending operation, if present.
 */
export async function readPendingArchive(
  db: IDBDatabase,
  binding: Binding,
  guard: () => void,
): Promise<PendingArchive | undefined> {
  const view = selection(binding, guard);
  const library = await archiveLibrary(db, view);
  const pending = await readVerified(db, library);
  view.check();
  return pending;
}

/** Match Folio choices against the exact image witnessed by the reservation.
 * @param choice - Copied item identities in their original display order.
 * @param displayed - The same selection before session or storage checks.
 * @param resources - Confirmed image passed to the Rust request builder.
 */
function checkSelection(
  choice: ArchiveChoice,
  displayed: ArchiveSelection["displayed"],
  resources: Awaited<ReturnType<typeof resourceCheckpoint>>,
) {
  if (!choice.items && displayed === undefined) return;
  const ids = choice.items ?? [choice.item];
  if (displayed?.length !== ids.length) throw new StaleArticleSelection();
  const { summaries } = resourceSnapshot(resources);
  const confirmed = new Map(summaries.map((row) => [row.id, row]));
  for (const [index, id] of ids.entries()) {
    const expected = displayed[index];
    const actual = confirmed.get(id);
    if (
      expected?.id !== id ||
      !actual ||
      expected.generation !== actual.generation ||
      expected.lifecycle !== actual.lifecycle ||
      expected.folder !== actual.folder
    )
      throw new StaleArticleSelection();
  }
}

/** Reserve a shared sequence and persist the exact request and local receipt atomically.
 * @param db - Authoritative browser store.
 * @param binding - Selected library, account, and device.
 * @param action - Chosen article, explicit destination and live-view fence.
 * @returns Verified durable operation ready for an explicit send.
 */
export async function stageArchive(
  db: IDBDatabase,
  binding: Binding,
  action: StageAction,
): Promise<PendingArchive> {
  const choice = archiveChoice(action);
  const displayed = structuredClone(action.displayed);
  const view = selection(binding, action.guard);
  const operation = "operation:" + crypto.randomUUID();
  const library = await archiveLibrary(db, view, operation);
  if (
    library.pending !== undefined ||
    library.collision !== undefined ||
    (await hasPendingEdit(db, library.scope))
  )
    throw new PendingLibraryEdit();
  const resources = await resourceCheckpoint(db, library.binding);
  view.check();
  checkSelection(choice, displayed, resources);
  const intent: ArchiveIntent = {
    ...choice,
    operation,
    sequence: library.binding.last_sequence + 1,
  };
  const edit = reserve_article_edit(
    intentJson(library.binding, intent),
    resources.cursor ?? "",
    resources.state,
    library.state.revision,
    library.state.bytes,
  );
  try {
    const { request: bytes, hash } = edit;
    if (!bytes || !hash) throw Error("Missing archive request.");
    await commitRows(db, library.scope, {
      expected: library.generation,
      witness: resources,
      guard: view.check,
      rows: [
        ["state", { revision: edit.revision, bytes: edit.state }],
        ["binding", edit.binding],
        [
          "receipt/" + operation,
          { revision: edit.revision, bytes: edit.receipt },
        ],
        [
          "outbox/" + operation,
          { destination: library.binding.remote, bytes, hash },
        ],
        [archiveKey, intent],
      ],
    });
  } finally {
    edit.free();
  }
  const saved = await readPendingArchive(db, binding, view.check);
  if (saved?.operation !== operation)
    throw Error("The pending library edit changed.");
  return saved;
}

/** Apply a verified terminal outcome to only the selected pending operation.
 * @param db - Authoritative browser store.
 * @param binding - Current reader identity.
 * @param action - Original operation, bounded HTTP 200 body and live-view fence.
 * @returns Terminal outcome; downloaded feed state remains authoritative.
 */
export async function confirmArchive(
  db: IDBDatabase,
  binding: Binding,
  action: ConfirmAction,
): Promise<ArchiveOutcome> {
  const { operation, guard } = action;
  const view = selection(binding, guard);
  const limit = 4096;
  if (action.replyBytes.length > limit)
    throw Error("Oversized mutation outcome.");
  const reply = action.replyBytes.slice();
  const library = await archiveLibrary(db, view);
  const pending = await readVerified(db, library);
  if (!pending || pending.operation !== operation)
    throw Error("The pending library edit changed.");
  const outcome = pending.items
    ? validate_article_group_outcome(
        intentJson(library.binding, pending),
        pending.bytes,
        reply,
      )
    : validate_article_outcome(
        JSON.stringify(library.binding),
        pending.item,
        pending.target,
        operation,
        pending.sequence,
        pending.bytes,
        reply,
      );
  if (
    outcome !== "Accepted" &&
    outcome !== "NoOp" &&
    outcome !== "RejectedDeleted" &&
    outcome !== "RejectedInvalidState"
  )
    throw Error("Unsupported archive outcome.");
  await commitRows(db, library.scope, {
    expected: library.generation,
    rows: [],
    remove: [archiveKey, "outbox/" + operation],
    guard: view.check,
  });
  view.check();
  return outcome;
}
