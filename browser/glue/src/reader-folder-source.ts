import {
  restore_resources,
  valid_replica,
} from "../../../target/browser-store/openpaper_browser";
import { resourceCheckpoint, type ArticleOrganization } from "./resources";
import { confirmedScope, type Binding } from "./confirmed";
import type { SessionIdentity } from "./session";
import { readTagNames } from "./tag-names";
import { tagEntries } from "./tag-entries";
import { readFolderNames } from "./folder-names";
import { folderEntries } from "./folder-filter";
import { readRow } from "./storage";
import {
  checkedChoicePage,
  choiceProtocols,
  type ChoiceKind,
  folderPageSize,
  validChoiceOffset,
} from "./linked-folder-protocol";

const maxBinding = 4096;

/** Read just the selected replica binding, which another tab can replace during a lookup.
 * @param db - Local reader database.
 * @param local - Independently selected replica ID.
 * @param scope - Pinned confirmed namespace, excluding the mutable device sequence.
 * @returns Whether the durable replica still owns the namespace.
 */
async function matchesStoredBinding(
  db: IDBDatabase,
  local: string,
  scope: string,
) {
  const raw = await readRow(db, ["library", local], "binding");
  return (
    typeof raw === "string" &&
    raw.length <= maxBinding &&
    valid_replica(local, raw) &&
    JSON.stringify(confirmedScope(JSON.parse(raw) as Binding)) === scope
  );
}

/** Slice the requested entity identities from the verified resource checkpoint.
 * @param checkpoint - Locally downloaded image for this replica.
 * @param kind - Select folders or confirmed tags from the organization projection.
 * @param offset - First requested creation-order position.
 * @returns Bounded IDs and whether a later page exists.
 */
function choiceIds(
  checkpoint: Awaited<ReturnType<typeof resourceCheckpoint>>,
  kind: ChoiceKind,
  offset: number,
) {
  const { saved, state, cursor } = checkpoint;
  if (cursor === null) return { ids: [], more: false };
  const view = restore_resources(saved, cursor, state);
  try {
    const all =
      kind === "Folder"
        ? view.folders
        : (JSON.parse(view.organization) as ArticleOrganization).tags;
    return {
      ids: all.slice(offset, offset + folderPageSize),
      more: offset + folderPageSize < all.length,
    };
  } finally {
    view.free();
  }
}

/** Bind an opt-in reader to its verified replica without reading any options at mount.
 * @param db - Authoritative local reader database.
 * @param reader - View-owned replica and independent signed-in device identity.
 * @param reader.binding - Binding selected by the active account picker.
 * @param reader.identity - Verified device for this mounted reader.
 * @param kind - Confirmed entity exposed by this read.
 * @returns A guarded local read of one page, including empty folders or tags in creation order.
 */
export function readerChoiceSource(
  db: IDBDatabase,
  reader: { binding: Binding; identity: SessionIdentity },
  kind: ChoiceKind,
) {
  const { unavailable } = choiceProtocols[kind];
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
        throw Error(unavailable);
    };
    const checkReplica = async () => {
      check();
      if (!(await matchesStoredBinding(db, binding.local, scope)))
        throw Error(unavailable);
    };
    if (!validChoiceOffset(offset)) throw Error(unavailable);
    await checkReplica();
    check();
    const checkpoint = await resourceCheckpoint(db, binding);
    check();
    const { ids, more } = choiceIds(checkpoint, kind, offset);
    const readNames = kind === "Folder" ? readFolderNames : readTagNames;
    const entries = kind === "Folder" ? folderEntries : tagEntries;
    if (kind === "Tag" && ids.length) {
      await checkReplica();
      check();
    }
    const names = ids.length ? await readNames(db, binding, ids) : undefined;
    await checkReplica();
    check();
    return checkedChoicePage(
      { choices: entries(ids, names, offset), more },
      offset,
      kind,
    );
  };
}
