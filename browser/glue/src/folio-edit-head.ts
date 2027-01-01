import type { PendingArchive } from "./archive-outbox";
import { archiveLibrary, selection } from "./archive-outbox-store";
import { orderedHead } from "./folder-outbox";
import type { Binding } from "./confirmed";
import type { PendingTag } from "./tag-outbox";
import type { PendingOrder } from "./order-outbox";

export const retryOrder = "Retry order change";
export type ArchiveState = {
  order?: PendingOrder | undefined;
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
  const order = head && !folder && "expected" in head ? head : undefined;
  if (order) message = "Return to the list and choose " + retryOrder + ".";
  if (folder) message = "Finish the queued folder change in Library settings.";
  if (tag) message = "Return to the list and choose Retry tag change.";
  return {
    pending,
    tag,
    order,
    folder,
    message,
    busy: false,
    unavailable: false,
  };
}

/** Resolve filing, order, tag and folder controls from one verified queue generation.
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
 * @param passive - Omit account identifiers from the passive Folio notice.
 * @returns A safe label even when the queue changed or could not be read.
 */
export async function pendingEditStatus(
  db: IDBDatabase,
  binding: Binding,
  passive = false,
) {
  const head = await folioEditHead(db, binding, () => {}).catch(
    () => undefined,
  );
  if (head === "folder" && passive)
    return "Pending edit operation: Create folder.";
  if (head === "folder")
    return (
      "Pending edit operation: Create folder for " +
      binding.remote.account +
      "."
    );
  if (!head) return "Pending edit. Reopen the library to verify the change.";
  if ("expected" in head)
    return "Pending edit. An order change is waiting for confirmation.";
  if ("command" in head)
    return "Pending edit. A tag change is waiting for confirmation.";
  return "Pending edit. An article move is waiting for confirmation.";
}

/** Keep the picker label consistent with the verified work and the selected reader.
 * @param db - Local store owning the selected queue.
 * @param replica - Current selected replica and the presence of outbox bytes.
 * @param replica.binding - Confirmed grant scope for the queue lookup.
 * @param replica.pending - Local marker from the current picker read.
 * @param passive - Avoid repeating the account identity in passive Folio updates.
 * @returns Picker label for this read only.
 */
export async function selectedEditStatus(
  db: IDBDatabase,
  replica: { binding: Binding; pending: unknown },
  passive: boolean,
) {
  if (replica.pending) return pendingEditStatus(db, replica.binding, passive);
  return passive
    ? "No pending edits."
    : "No pending edits for " + replica.binding.remote.account + ".";
}
