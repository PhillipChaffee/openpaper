import {
  restore_resources,
  valid_replica,
} from "../../../target/browser-store/openpaper_browser";
import { resourceCheckpoint } from "./resources";
import { confirmedScope, type Binding } from "./confirmed";
import type { SessionIdentity } from "./session";
import { readFolderNames } from "./folder-names";
import { folderEntries } from "./folder-filter";
import { readRow } from "./storage";
import {
  checkedFolderPage,
  folderPageSize,
  foldersUnavailable,
} from "./linked-folder-protocol";

const maxBinding = 4096;

/** Read just the selected replica binding, which another tab can replace during a lookup.
 * @param db - Local reader database.
 * @param local - Independently selected replica ID.
 * @param scope - Pinned confirmed namespace, excluding the mutable device sequence.
 */
async function checkStoredBinding(
  db: IDBDatabase,
  local: string,
  scope: string,
) {
  const raw = await readRow(db, ["library", local], "binding");
  if (
    typeof raw !== "string" ||
    raw.length > maxBinding ||
    !valid_replica(local, raw) ||
    JSON.stringify(confirmedScope(JSON.parse(raw) as Binding)) !== scope
  )
    throw Error(foldersUnavailable);
}

/** Bind an opt-in reader to its verified replica without reading any options at mount.
 * @param db - Authoritative local reader database.
 * @param reader - View-owned replica and independent signed-in device identity.
 * @param reader.binding - Binding selected by the active account picker.
 * @param reader.identity - Verified device for this mounted reader.
 * @returns A guarded local read of one page, including empty folders in creation order.
 */
export function readerFolderSource(
  db: IDBDatabase,
  reader: { binding: Binding; identity: SessionIdentity },
) {
  const binding = structuredClone(reader.binding);
  const scope = JSON.stringify(confirmedScope(binding));
  return async (offset: number, current: () => void) => {
    const check = () => {
      current();
      const { identity } = reader;
      if (
        scope !== JSON.stringify(confirmedScope(reader.binding)) ||
        identity.server !== binding.remote.server ||
        identity.account !== binding.remote.account ||
        identity.library !== binding.remote.library ||
        identity.device !== binding.device ||
        identity.epoch !== binding.epoch
      )
        throw Error(foldersUnavailable);
    };
    check();
    await checkStoredBinding(db, binding.local, scope);
    check();
    const { saved, cursor, state } = await resourceCheckpoint(db, binding);
    check();
    let ids: string[] = [];
    let more = false;
    if (cursor !== null) {
      const view = restore_resources(saved, cursor, state);
      try {
        const folders = view.folders;
        ids = folders.slice(offset, offset + folderPageSize);
        more = offset + ids.length < folders.length;
      } finally {
        view.free();
      }
    }
    const names = ids.length
      ? await readFolderNames(db, binding, ids)
      : undefined;
    check();
    await checkStoredBinding(db, binding.local, scope);
    check();
    return checkedFolderPage(
      { choices: folderEntries(ids, names, offset), more },
      offset,
    );
  };
}
