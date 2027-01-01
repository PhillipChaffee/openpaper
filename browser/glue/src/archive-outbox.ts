import {
  reserve_article_edit,
  reserve_order_edit,
  reserve_tag_edit,
  validate_tag_outcome,
  validate_order_outcome,
  validate_article_outcome,
  validate_article_group_outcome,
} from "../../../target/browser-store/openpaper_browser";
import { orderedHead } from "./folder-outbox";
import { PendingLibraryEdit, withOrderNameLock } from "./order-name-lock";
import {
  orderJson,
  orderProjection,
  type OrderWitness,
  expectedJson,
  orderKey,
  type OrderSelection,
  type PendingOrder,
} from "./order-intent";
import { tagKey, type PendingTag, type TagCommand } from "./tag-intent";
import { commitRows } from "./storage";
import { resourceCheckpoint, resourceSnapshot } from "./resources";
import type { Binding } from "./confirmed";
import {
  archiveChoice,
  archiveKey,
  archiveLibrary,
  hasPendingEdit,
  selection,
  intentJson,
  type ArchiveChoice,
  type ArchiveSelection,
  StaleArticleSelection,
  type PendingArchive,
} from "./archive-outbox-store";

export type { ArchiveTarget, PendingArchive } from "./archive-outbox-store";
export { PendingLibraryEdit } from "./order-name-lock";
type StageAction = ArchiveSelection & { guard: () => void };
export type ConfirmAction = {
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
  const { edit } = await orderedHead(db, library);
  view.check();
  return edit && "target" in edit ? edit : undefined;
}

/** Match Folio choices against the exact image witnessed by the reservation.
 * @param ids - Copied item identities in their original display order.
 * @param displayed - The same selection before session or storage checks.
 * @param resources - Confirmed image passed to the Rust request builder.
 */
function checkSelection(
  ids: readonly string[],
  displayed: ArchiveSelection["displayed"],
  resources: Awaited<ReturnType<typeof resourceCheckpoint>>,
) {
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
  const saved = await reserveEdit(db, binding, {
    choice,
    displayed,
    guard: action.guard,
  });
  if (!("target" in saved)) throw Error(changed);
  return saved;
}

const changed = "The pending library edit changed.";
type Reservation = OrderWitness & {
  choice: ArchiveChoice | { command: TagCommand } | OrderSelection;
  displayed: ArchiveSelection["displayed"];
  guard: () => void;
};

type Preparation = Reservation & { operation: string };
/** Compare displayed identities and reserve against the same bounded resource image.
 * @param library - Live device binding and optimistic state.
 * @param resources - Confirmed image used for the commit witness.
 * @param action - Detached selection and proposed operation.
 * @returns Marker key, intent and caller-owned Wasm edit.
 */
function prepareEdit(
  library: Awaited<ReturnType<typeof archiveLibrary>>,
  resources: Awaited<ReturnType<typeof resourceCheckpoint>>,
  action: Preparation,
) {
  const { choice, displayed } = action;
  const maxImage = 4_194_304;
  const maxCursor = 512;
  if (
    resources.state.length > maxImage ||
    (resources.cursor?.length ?? 0) > maxCursor
  )
    throw Error("Oversized resource checkpoint.");
  const identity = {
    operation: action.operation,
    sequence: library.binding.last_sequence + 1,
  };
  const checkpoint = [
    resources.cursor ?? "",
    resources.state,
    library.state.revision,
    library.state.bytes,
  ] as const;
  if ("expected" in choice) {
    const maxArticles = 256;
    if (
      choice.items.length > maxArticles ||
      choice.expected.length > maxArticles ||
      !resources.cursor ||
      /[^!-~]/u.test(resources.cursor)
    )
      throw Error("Invalid order checkpoint.");
    if (
      action.projection !== undefined &&
      action.projection !== orderProjection(resourceSnapshot(resources))
    )
      throw new StaleArticleSelection();
    const intent = { ...choice, ...identity };
    const edit = reserve_order_edit(
      orderJson(library.binding, intent),
      expectedJson(intent.expected),
      ...checkpoint,
    );
    return { edit, intent, key: orderKey };
  }
  if ("command" in choice) {
    if ("item" in choice.command)
      checkSelection([choice.command.item], displayed, resources);
    else if (displayed?.[0])
      checkSelection([displayed[0].id], displayed, resources);
  } else if (choice.items || displayed !== undefined)
    checkSelection(choice.items ?? [choice.item], displayed, resources);
  const intent = { ...choice, ...identity };
  const tagged = "command" in intent;
  const reserve = tagged ? reserve_tag_edit : reserve_article_edit;
  const edit = reserve(intentJson(library.binding, intent), ...checkpoint);

  return { edit, intent, key: tagged ? tagKey : archiveKey };
}

/** Allocate one V2 device sequence from the current binding and confirmed snapshot.
 * @param db - Authoritative store.
 * @param binding - Selected replica and device.
 * @param action - Detached choice, displayed witnesses and active session guard.
 * @returns Frozen request read back from the same library after commit.
 */
export async function reserveEdit(
  db: IDBDatabase,
  binding: Binding,
  action: Reservation,
): Promise<PendingArchive | PendingTag | PendingOrder> {
  const view = selection(binding, action.guard);
  const reserve = () => reserveAtSelection(db, view, action);
  return "expected" in action.choice
    ? withOrderNameLock(db, view, reserve)
    : reserve();
}

/** Commit the prepared change against the original guarded library generation.
 * @param db - Authoritative browser store.
 * @param view - Selected library and device, pinned before acquiring any lock.
 * @param action - Detached command and display witnesses.
 * @returns The verified reservation read back from the committed queue.
 */
async function reserveAtSelection(
  db: IDBDatabase,
  view: ReturnType<typeof selection>,
  action: Reservation,
) {
  const operation = "operation:" + crypto.randomUUID();
  const library = await archiveLibrary(db, view, operation);
  if (library.collision !== undefined || (await hasPendingEdit(db, library)))
    throw new PendingLibraryEdit();
  const resources = await resourceCheckpoint(db, library.binding);
  view.check();
  const { edit, intent, key } = prepareEdit(library, resources, {
    ...action,
    operation,
  });
  try {
    const { request: bytes, hash } = edit;
    if (!bytes || !hash) throw Error("Missing library request.");
    await commitRows(db, library.scope, {
      expected: library.generation,
      witness: resources,
      ...(key === orderKey && action.projection !== undefined
        ? { witnessConflict: new StaleArticleSelection() }
        : {}),
      strict: true,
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
        [key, intent],
      ],
    });
  } finally {
    edit.free();
  }
  const { edit: saved } = await orderedHead(db, await archiveLibrary(db, view));
  view.check();
  if (saved?.operation !== operation) throw Error(changed);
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
  return confirmEdit(db, binding, { action, key: archiveKey });
}

type Pending = PendingArchive | PendingTag | PendingOrder;
const markerKey = (pending: Pending) => {
  if ("expected" in pending) return orderKey;
  return "command" in pending ? tagKey : archiveKey;
};

/** Verify the response using the operation-specific Wasm protocol.
 * @param binding - Independently selected current replica.
 * @param pending - Verified head of the shared device queue.
 * @param reply - Detached original service response.
 * @returns Terminal result for the exact stored POST.
 */
function terminalResult(binding: Binding, pending: Pending, reply: Uint8Array) {
  if ("expected" in pending)
    return validate_order_outcome(
      orderJson(binding, pending),
      pending.bytes,
      reply,
    );
  if ("command" in pending || pending.items) {
    const validate =
      "command" in pending
        ? validate_tag_outcome
        : validate_article_group_outcome;
    return validate(intentJson(binding, pending), pending.bytes, reply);
  }
  return validate_article_outcome(
    JSON.stringify(binding),
    pending.item,
    pending.target,
    pending.operation,
    pending.sequence,
    pending.bytes,
    reply,
  );
}

/** Verify the frozen request again before consuming the selected marker.
 * @param db - Authoritative browser store.
 * @param binding - Selected replica with independent identity.
 * @param confirmation - Expected marker and caller-supplied action.
 * @param confirmation.key - Marker selected by the operation-specific entry point.
 * @param confirmation.action - Original operation, response body and guard.
 * @returns Terminal outcome for the original reservation.
 */
export async function confirmEdit(
  db: IDBDatabase,
  binding: Binding,
  confirmation: { action: ConfirmAction; key: ReturnType<typeof markerKey> },
): Promise<ArchiveOutcome> {
  const { key, action } = confirmation;
  if (
    !["operation", "replyBytes", "guard"].every((field) =>
      Object.hasOwn(action, field),
    )
  )
    throw Error(changed);
  const { operation, guard, replyBytes } = action;
  const limit = 4096;
  const typedArray: object = Object.getPrototypeOf(
    Uint8Array.prototype,
  ) as object;
  if (Reflect.get(typedArray, Symbol.toStringTag, replyBytes) !== "Uint8Array")
    throw Error("Oversized mutation outcome.");
  const length = Reflect.get(typedArray, "length", replyBytes) as number;
  if (length > limit) throw Error("Oversized mutation outcome.");
  const reply = new Uint8Array(length);
  reply.set(replyBytes);
  const view = selection(binding, guard);
  const library = await archiveLibrary(db, view);
  const { edit: pending } = await orderedHead(db, library);
  if (!pending || pending.operation !== operation || markerKey(pending) !== key)
    throw Error(changed);
  const outcome = terminalResult(library.binding, pending, reply);
  if (
    outcome !== "Accepted" &&
    outcome !== "NoOp" &&
    outcome !== "RejectedDeleted" &&
    outcome !== "RejectedInvalidState"
  )
    throw Error("Unsupported mutation outcome.");
  await commitRows(db, library.scope, {
    expected: library.generation,
    rows: [],
    strict: true,
    remove: [key, "outbox/" + operation],
    guard: view.check,
  });
  // The guarded commit has consumed the tag reservation and settled its outcome.
  if (key === archiveKey) view.check();
  return outcome;
}
