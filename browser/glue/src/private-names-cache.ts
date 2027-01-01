import { SourceDigest } from "../../../target/browser-store/openpaper_browser";
import { maxFolderLookupBytes } from "./article-transport";
import { nameProtocols, type NameSelection } from "./private-name-protocol";
import { confirmedScope } from "./confirmed";
import { commitRows, readCheckpoint } from "./storage";

type NameReply = {
  ids: string;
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
 * @param selection - Independently selected local and remote replica.
 * @param saved - Original arguments and service bytes.
 * @returns Requested IDs and their verified, immutable names.
 */
function verified(selection: NameSelection, saved: NameReply) {
  const { binding, kind } = selection;
  const rows = JSON.parse(
    nameProtocols[kind].verify(
      JSON.stringify(binding),
      saved.ids,
      saved.assignment,
      saved.bytes,
    ),
  ) as ({ name: string | null } & Record<typeof kind, string>)[];
  return new Map(
    rows.flatMap((row) =>
      row.name === null ? [] : [[row[kind], row.name] as const],
    ),
  );
}

/** Ignore malformed optional cache data while keeping independently verified replies usable.
 * @param selection - Selected replica.
 * @param value - Immutable stored batch.
 * @returns Verified non-null names, if this is a valid reply.
 */
function reopen(selection: NameSelection, value: unknown) {
  const record = value as
    | Partial<{
        folders: string;
        tags: string;
        assignment: string;
        bytes: Uint8Array;
        digest: string;
      }>
    | undefined;
  const ids = record?.[nameProtocols[selection.kind].plural];
  if (
    !record ||
    typeof ids !== "string" ||
    ids.length > maxFolderLookupBytes ||
    (record.assignment !== undefined &&
      (typeof record.assignment !== "string" ||
        record.assignment.length > maxFolderLookupBytes)) ||
    !(record.bytes instanceof Uint8Array) ||
    record.bytes.length > maxFolderLookupBytes ||
    checksum(record.bytes) !== record.digest
  )
    return undefined;
  try {
    return verified(selection, {
      ids,
      assignment: record.assignment,
      bytes: record.bytes,
    });
  } catch {
    return undefined;
  }
}

/** Read the selected name indexes and revalidate each referenced batch once.
 * @param db - Reader store.
 * @param selection - Verified replica selection.
 * @param ids - Requested confirmed identifiers.
 * @returns The cache generation and verified requested names.
 */
export async function cachedNames(
  db: IDBDatabase,
  selection: NameSelection,
  ids: readonly string[],
) {
  const scope = [
    selection.kind + "-names",
    ...confirmedScope(selection.binding),
  ];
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
      keys.map((key, index) => [key, reopen(selection, batches.values[index])]),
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
 * @param batch - New index generation and type of the immutable names.
 * @param batch.next - Generation of the reply indexed here.
 * @param batch.kind - Type of confirmed name used in conflict errors.
 * @returns Cache keys needing an index entry.
 */
function newIndexes(
  names: Map<string, string>,
  saved: Map<string, string>,
  batch: { next: number; kind: NameSelection["kind"] },
) {
  const rows: [string, unknown][] = [];
  for (const [id, name] of names) {
    const prior = saved.get(id);
    if (prior === undefined) rows.push([id, batch.next]);
    else if (prior !== name)
      throw Error(`The confirmed ${batch.kind} name changed.`);
  }
  return rows;
}

/** Publish each original reply once, indexing only confirmed names. A concurrent
 * writer can add immutable evidence between the read and commit, so retry the CAS.
 * @param db - Reader store.
 * @param selection - Independently verified selected replica.
 * @param write - Verified original transport argument, response and session fence.
 * @param write.reply - Original request arguments and bounded reply bytes.
 * @param write.guard - Session fence checked inside the write.
 */
export async function cacheNames(
  db: IDBDatabase,
  selection: NameSelection,
  write: { reply: NameReply; guard: () => void },
) {
  const { reply, guard } = write;
  const names = verified(selection, reply);
  if (!names.size) return;
  for (;;) {
    guard();
    const {
      scope,
      generation,
      names: saved,
    } = await cachedNames(db, selection, [...names.keys()]);
    guard();
    const rows = newIndexes(names, saved, {
      next: generation + 1,
      kind: selection.kind,
    });
    if (!rows.length) return;
    rows.push([
      "reply/" + String(generation + 1),
      {
        [nameProtocols[selection.kind].plural]: reply.ids,
        assignment: reply.assignment,
        bytes: reply.bytes,
        digest: checksum(reply.bytes),
      },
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
