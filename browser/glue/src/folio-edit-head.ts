import type { PendingArchive } from "./archive-outbox";
import { archiveLibrary, selection } from "./archive-outbox-store";
import { orderedHead } from "./folder-outbox";
import type { Binding } from "./confirmed";
import type { PendingTag } from "./tag-outbox";
export type ArchiveState = {
  tag?: PendingTag | undefined;
  folder?: boolean;
  pending?: PendingArchive | undefined;
  busy: boolean;
  unavailable: boolean;
  message: string;
};
/** Explain the verified owner of the next device operation.
 * @param head - Sole checked head, including a folder queued in settings.
 * @param message - Filing result when no earlier edit takes precedence.
 * @returns Availability and recovery state shared by list and reader.
 */
export function checked(
  head: Awaited<ReturnType<typeof folioEditHead>>,
  message: string,
): ArchiveState {
  const folder = head === "folder";
  const pending = head && !folder && "target" in head ? head : undefined;
  const tag = head && !folder && "command" in head ? head : undefined;
  if (folder) message = "Finish the queued folder change in Library settings.";
  if (tag) message = "Return to the list and choose Retry tag change.";
  return { pending, tag, folder, message, busy: false, unavailable: false };
}

/** Resolve filing, tag and folder controls from one verified queue generation.
 * @param db - Local reader store.
 * @param binding - Mounted replica, independent of stored rows.
 * @param guard - Session fence checked throughout the read.
 * @returns Exact editable reservation or the presence of an earlier folder.
 */
export async function folioEditHead(
  db: IDBDatabase,
  binding: Binding,
  guard: () => void,
) {
  const scope = selection(binding, guard);
  const { edit, folder } = await orderedHead(
    db,
    await archiveLibrary(db, scope),
  );
  scope.check();
  return folder ? ("folder" as const) : edit;
}

/** Describe only verified work in the picker without printing any outbox key.
 * @param db - Current reader store, also readable without a live session.
 * @param binding - Selected replica. The picker checks its revision before painting.
 * @returns A safe label even when the queue changed or could not be read.
 */
export async function pendingEditStatus(db: IDBDatabase, binding: Binding) {
  const head = await folioEditHead(db, binding, () => {}).catch(
    () => undefined,
  );
  if (head === "folder")
    return (
      "Pending edit operation: Create folder for " +
      binding.remote.account +
      "."
    );
  if (!head) return "Pending edit. Reopen the library to verify the change.";
  if ("command" in head)
    return "Pending edit. A tag change is waiting for confirmation.";
  return "Pending edit. An article move is waiting for confirmation.";
}
