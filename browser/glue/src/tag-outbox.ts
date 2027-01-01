import {
  confirmEdit,
  reserveEdit,
  type ArchiveOutcome,
  type ConfirmAction,
} from "./archive-outbox";
import {
  archiveLibrary,
  selection,
  StaleArticleSelection,
  type ArchiveSelection,
} from "./archive-outbox-store";
import { orderedHead } from "./folder-outbox";
import type { Binding } from "./confirmed";
import {
  tagChoice,
  tagKey,
  type TagCommand,
  type PendingTag,
} from "./tag-intent";

export { tagChoice, type TagCommand, type PendingTag } from "./tag-intent";
type Article = NonNullable<ArchiveSelection["displayed"]>[number];
export type TagSelection = Readonly<{
  command: TagCommand;
  displayed?: Article | undefined;
}>;
export type TagAction = TagSelection & Readonly<{ retry?: string }>;
export type TagOutcome = ArchiveOutcome;

/** Read the original verified tag request only when it leads the device queue.
 * @param db - Authoritative browser store.
 * @param binding - Selected local and remote device identity.
 * @param guard - Caller-owned session and view fence.
 * @returns A detached reservation for explicit retry, if present.
 */
export async function readPendingTag(
  db: IDBDatabase,
  binding: Binding,
  guard: () => void,
): Promise<PendingTag | undefined> {
  const view = selection(binding, guard);
  const library = await archiveLibrary(db, view);
  const { edit } = await orderedHead(db, library);
  view.check();
  return edit && "command" in edit ? edit : undefined;
}

/** Pin the displayed article before any asynchronous session or store work.
 * @param item - Validated membership target.
 * @param shown - Witness from the displayed row.
 * @returns Detached fields compared against the verified resource snapshot.
 */
export function tagWitness(item: string, shown: Article | undefined): Article {
  if (!shown) throw new StaleArticleSelection();
  const { id, generation, lifecycle, folder } = shown;
  if (
    id !== item ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !["Inbox", "Archived", "Trashed"].includes(lifecycle) ||
    (folder !== null && typeof folder !== "string")
  )
    throw new StaleArticleSelection();
  return { id, generation, lifecycle, folder };
}

/** Membership edits require their article. A creation may also have a local article witness.
 * @param command - Detached wire intent, independent of the local witness.
 * @param shown - Original displayed row for this explicit action.
 * @returns A detached witness, absent for standalone creation.
 */
export function tagTarget(command: TagCommand, shown: Article | undefined) {
  if ("item" in command) return tagWitness(command.item, shown);
  if (shown === undefined) return undefined;
  if (shown.lifecycle === "Trashed") throw new StaleArticleSelection();
  return tagWitness(shown.id, shown);
}

/** Reserve a tag edit against the current confirmed snapshot, without changing it.
 * @param db - Authoritative browser store.
 * @param binding - Selected local and remote device identity.
 * @param action - Explicit command, displayed article for article actions and live guard.
 * @returns Recovered durable request for the next shared device sequence.
 */
export async function stageTag(
  db: IDBDatabase,
  binding: Binding,
  action: TagSelection & { guard: () => void },
): Promise<PendingTag> {
  const command = tagChoice(action.command);
  const target = tagTarget(command, action.displayed);
  const saved = await reserveEdit(db, binding, {
    choice: { command },
    displayed: target ? [target] : undefined,
    guard: action.guard,
  });
  if (!("command" in saved)) throw Error("The pending tag edit changed.");
  return saved;
}

/** Release only the original tag operation after a verified terminal response.
 * @param db - Authoritative browser store.
 * @param binding - Selected local and remote device identity.
 * @param action - Original operation, bounded HTTP 200 body and live guard.
 * @returns Terminal result, leaving the receipt and all confirmed data intact.
 */
export async function confirmTag(
  db: IDBDatabase,
  binding: Binding,
  action: ConfirmAction,
): Promise<TagOutcome> {
  return confirmEdit(db, binding, { ...action, key: tagKey });
}
