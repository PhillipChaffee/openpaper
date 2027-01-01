import { verify_folder_retry } from "../../../target/browser-store/openpaper_browser";
import { frozenRows, type archiveLibrary } from "./archive-outbox-store";

export const folderBatchSize = 16;
export type PendingFolder = Readonly<{
  operation: string;
  sequence: number;
  folder: string;
  bytes: Uint8Array;
}>;
export type FolderOutcome = "Accepted" | "NoOp";
const maxOperation = 64;
const invalid = "Invalid stored folder mutation or receipt.";
type Library = Awaited<ReturnType<typeof archiveLibrary>>;
type Stored = { operation: string; raw: unknown; receipt: unknown };

/** Enumerate at most one page of outbox keys. UUID order is only the scan cursor.
 * @param db - Authoritative store.
 * @param scope - Library namespace.
 * @param after - Previous batch's last complete row key.
 * @returns Full scoped outbox row names.
 */
export async function folderKeys(
  db: IDBDatabase,
  scope: string[],
  after?: string,
): Promise<string[]> {
  const page = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const tx = db.transaction("rows");
    const range = IDBKeyRange.bound(
      [...scope, after ?? "outbox/"],
      [...scope, "outbox0"],
      after !== undefined,
      true,
    );
    const keys = tx.objectStore("rows").getAllKeys(range, folderBatchSize);
    tx.oncomplete = () => {
      resolve(keys.result);
    };
    tx.onabort = () => {
      reject(tx.error ?? Error("Could not inspect the library outbox."));
    };
  });
  return page.map((key) => {
    if (
      !Array.isArray(key) ||
      key.length !== scope.length + 1 ||
      typeof key[scope.length] !== "string"
    )
      throw Error(invalid);
    return key[scope.length] as string;
  });
}

/** Validate the local and remote scope, durable receipt, frozen bytes and optional terminal reply.
 * @param library - Selected live replica and current authoring checkpoint.
 * @param stored - Operation key, outbox value and matching local receipt row.
 * @param reply - Service response for the selected operation when confirming.
 * @returns Verified sequence and the original request, plus a successful outcome if requested.
 */
export function verifyFolder(
  library: Library,
  stored: Stored,
  reply?: Uint8Array,
): { pending: PendingFolder; outcome?: FolderOutcome } {
  const { operation } = stored;
  if (operation.length > maxOperation) throw Error(invalid);
  const { bytes, receipt } = frozenRows(library.binding, stored, invalid);
  const verified = verify_folder_retry(
    JSON.stringify(library.binding),
    operation,
    library.state.revision,
    library.state.bytes,
    receipt.revision,
    receipt.bytes,
    bytes,
  );
  try {
    const pending = {
      operation,
      folder: verified.folder,
      sequence: verified.sequence,
      bytes,
    };
    if (!reply) return { pending };
    const outcome = verified.outcome(reply);
    if (outcome !== "Accepted" && outcome !== "NoOp")
      throw Error("Unconfirmed folder mutation.");
    return { pending, outcome };
  } finally {
    verified.free();
  }
}
