import {
  SourceDigest,
  verify_folder_names_reply,
} from "../../../target/browser-store/openpaper_browser";
import { maxFolderLookupBytes } from "./article-transport";
import { confirmedScope, type Binding } from "./confirmed";
import { commitRows, readCheckpoint } from "./storage";

type NameReply = {
  folders: string;
  assignment: string | undefined;
  bytes: Uint8Array;
};

/** Checksum the original bounded bytes before indexing or reopening them.
 * @param bytes - Exact service reply.
 * @returns The digest recorded alongside the original reply.
 */
function checksum(bytes: Uint8Array) {
  const digest = new SourceDigest();
  digest.update(bytes);
  return digest.finish();
}

/** Recover only canonical, non-null rows from a reply for the supplied replica.
 * @param binding - Independently selected local and remote replica.
 * @param saved - Original arguments and service bytes.
 * @returns Folder IDs and their verified, immutable names.
 */
function verified(binding: Binding, saved: NameReply) {
  const rows = JSON.parse(
    verify_folder_names_reply(
      JSON.stringify(binding),
      saved.folders,
      saved.assignment,
      saved.bytes,
    ),
  ) as { folder: string; name: string | null }[];
  return new Map(
    rows.flatMap(({ folder, name }) =>
      name === null ? [] : [[folder, name] as const],
    ),
  );
}

/** Ignore malformed optional cache data while keeping independently verified replies usable.
 * @param binding - Selected replica.
 * @param value - Immutable stored batch.
 * @returns Verified non-null names, if this is a valid reply.
 */
function reopen(binding: Binding, value: unknown) {
  const record = value as Partial<NameReply & { digest: string }> | undefined;
  if (
    typeof record?.folders !== "string" ||
    record.folders.length > maxFolderLookupBytes ||
    (record.assignment !== undefined &&
      (typeof record.assignment !== "string" ||
        record.assignment.length > maxFolderLookupBytes)) ||
    !(record.bytes instanceof Uint8Array) ||
    record.bytes.length > maxFolderLookupBytes ||
    checksum(record.bytes) !== record.digest
  )
    return undefined;
  try {
    return verified(binding, {
      folders: record.folders,
      assignment: record.assignment,
      bytes: record.bytes,
    });
  } catch {
    return undefined;
  }
}

/** Read the selected name indexes and revalidate each referenced batch once.
 * @param db - Reader store.
 * @param binding - Verified replica selection.
 * @param ids - Requested real folder identifiers.
 * @returns The cache generation and verified requested names.
 */
export async function cachedNames(
  db: IDBDatabase,
  binding: Binding,
  ids: readonly string[],
) {
  const scope = ["folder-names", ...confirmedScope(binding)];
  const { generation, values } = await readCheckpoint(db, scope, ids);
  const keys = [
    ...new Set(
      values.filter(
        (id): id is number =>
          typeof id === "number" &&
          Number.isSafeInteger(id) &&
          id > 0 &&
          id <= generation,
      ),
    ),
  ];
  const names = new Map<string, string>();
  if (keys.length) {
    const batches = await readCheckpoint(
      db,
      scope,
      keys.map((key) => "reply/" + String(key)),
    );
    const byKey = new Map(
      keys.map((key, index) => [key, reopen(binding, batches.values[index])]),
    );
    ids.forEach((id, index) => {
      const name = byKey.get(values[index] as number)?.get(id);
      if (name !== undefined) names.set(id, name);
    });
  }
  return { scope, generation, names };
}

/** Build only new index entries, rejecting conflicting write-once names.
 * @param names - Names from the newly verified service reply.
 * @param saved - Revalidated names already stored.
 * @param next - Generation of the immutable batch being committed.
 * @returns Cache keys needing an index entry.
 */
function newIndexes(
  names: Map<string, string>,
  saved: Map<string, string>,
  next: number,
) {
  const rows: [string, unknown][] = [];
  for (const [id, name] of names) {
    const prior = saved.get(id);
    if (prior === undefined) rows.push([id, next]);
    else if (prior !== name) throw Error("The confirmed folder name changed.");
  }
  return rows;
}

/** Publish each original reply once, indexing only confirmed names. A concurrent
 * writer can add immutable evidence between the read and commit, so retry the CAS.
 * @param db - Reader store.
 * @param binding - Independently verified selected replica.
 * @param write - Verified original transport argument, response and session fence.
 * @param write.reply - Original request arguments and bounded reply bytes.
 * @param write.guard - Session fence checked inside the write.
 */
export async function cacheNames(
  db: IDBDatabase,
  binding: Binding,
  write: { reply: NameReply; guard: () => void },
) {
  const { reply, guard } = write;
  const names = verified(binding, reply);
  if (!names.size) return;
  for (;;) {
    guard();
    const {
      scope,
      generation,
      names: saved,
    } = await cachedNames(db, binding, [...names.keys()]);
    guard();
    const rows = newIndexes(names, saved, generation + 1);
    if (!rows.length) return;
    rows.push([
      "reply/" + String(generation + 1),
      { ...reply, digest: checksum(reply.bytes) },
    ]);
    try {
      await commitRows(db, scope, { expected: generation, rows, guard });
      return;
    } catch (error) {
      if (!(
        error instanceof Error && error.message === "Storage generation changed"
      ))
        throw error;
    }
  }
}
