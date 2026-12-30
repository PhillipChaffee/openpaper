import { folder_names_request } from "../../../target/browser-store/openpaper_browser";
import { articleTransport, type ArticleSession } from "./article-transport";
import { confirmedScope, type Binding } from "./confirmed";
import { cachedNames, cacheNames } from "./folder-names-cache";

const batchSize = 64;

/** Read verified names locally, including while signed out or disconnected.
 * @param db - Reader store.
 * @param binding - Selected replica identity.
 * @param ids - Confirmed folder IDs selected by the caller.
 * @returns Known names for this selection only.
 */
export async function readFolderNames(
  db: IDBDatabase,
  binding: Binding,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const selected = structuredClone(binding);
  const unique = [...new Set(ids)];
  const result = new Map<string, string>();
  for (let i = 0; i < unique.length; i += batchSize) {
    const batch = await cachedNames(
      db,
      selected,
      unique.slice(i, i + batchSize),
    );
    for (const [id, name] of batch.names) result.set(id, name);
  }
  return result;
}

/** Bind all network and cache steps to the original account, device and epoch.
 * @param session - Live, authenticated library selection.
 * @returns Frozen identity and a liveness check for the original view.
 */
function pinned(session: ArticleSession): ArticleSession {
  const binding = structuredClone(session.binding);
  const scope = JSON.stringify(confirmedScope(binding));
  return {
    ...session,
    binding,
    identity: structuredClone(session.identity),
    check: () => {
      session.check();
      session.signal?.throwIfAborted();
      if (scope !== JSON.stringify(confirmedScope(session.binding)))
        throw Error("Library selection changed.");
    },
  };
}

/** Send an authenticated batch and cache its verified names atomically.
 * @param db - Reader store.
 * @param transport - Live authenticated sender for this library.
 * @param query - Original replica, ordered IDs and optional name.
 * @param query.binding - Independently pinned replica.
 * @param query.ids - Distinct ordered IDs.
 * @param query.assignment - Explicit name for a single folder.
 */
async function fetchNames(
  db: IDBDatabase,
  transport: Awaited<ReturnType<typeof articleTransport>>,
  query: { binding: Binding; ids: readonly string[]; assignment?: string },
) {
  const { binding, ids, assignment } = query;
  const folders = JSON.stringify(ids);
  const body = folder_names_request(
    JSON.stringify(binding),
    folders,
    assignment,
  );
  const path =
    assignment === undefined ? "/v2/folders/names" : "/v2/folders/name";
  const bytes = await transport.send(path, body);
  transport.guard();
  await cacheNames(db, binding, {
    reply: { folders, assignment, bytes },
    guard: transport.guard,
  });
  transport.guard();
}

/** Look up uncached folder names without persisting an anonymous result.
 * @param db - Reader store.
 * @param session - Live authenticated selection.
 * @param ids - Requested confirmed folder IDs, in display order.
 */
export async function refreshFolderNames(
  db: IDBDatabase,
  session: ArticleSession,
  ids: readonly string[],
): Promise<void> {
  const selected = pinned(session);
  selected.check();
  const unique = [...new Set(ids)];
  const local = await readFolderNames(db, selected.binding, unique);
  const missing = unique.filter((id) => !local.has(id));
  selected.check();
  if (!missing.length) return;
  const transport = await articleTransport(
    selected,
    "Folder lookup timed out.",
  );
  for (let i = 0; i < missing.length; i += batchSize)
    await fetchNames(db, transport, {
      binding: selected.binding,
      ids: missing.slice(i, i + batchSize),
    });
}

/** Explicitly assign the first name to a confirmed folder on the selected service.
 * @param db - Reader store.
 * @param session - Live authenticated selection.
 * @param assignment - Explicit naming action.
 * @param assignment.id - Confirmed folder ID.
 * @param assignment.name - Exact user-selected name.
 */
export async function assignFolderName(
  db: IDBDatabase,
  session: ArticleSession,
  assignment: { id: string; name: string },
): Promise<void> {
  const { id, name } = assignment;
  const selected = pinned(session);
  const transport = await articleTransport(
    selected,
    "Folder assignment timed out.",
  );
  await fetchNames(db, transport, {
    binding: selected.binding,
    ids: [id],
    assignment: name,
  });
}
