import { articleTransport, type ArticleSession } from "./article-transport";
import { confirmedScope, type Binding } from "./confirmed";
import { selection } from "./archive-outbox-store";
import { orderKey } from "./order-intent";
import { PendingLibraryEdit, withOrderNameLock } from "./order-name-lock";
import { readCheckpoint } from "./storage";
import { cachedNames, cacheNames } from "./private-names-cache";
import { nameProtocols, type NameSelection } from "./private-name-protocol";

const batchSize = 64;

/** Read verified names locally, including while signed out or disconnected.
 * @param db - Reader store.
 * @param selection - Selected name type and replica identity.
 * @param ids - Confirmed IDs selected by the caller.
 * @returns Known names for this selection only.
 */
async function readNames(
  db: IDBDatabase,
  selection: NameSelection,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const selected = structuredClone(selection);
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
 * @param query.selection - Independently pinned replica and name type.
 * @param query.ids - Distinct ordered IDs.
 * @param query.assignment - Explicit name for a single ID.
 */
async function fetchNames(
  db: IDBDatabase,
  transport: Awaited<ReturnType<typeof articleTransport>>,
  query: {
    selection: NameSelection;
    ids: readonly string[];
    assignment?: string;
  },
) {
  const { selection, ids, assignment } = query;
  const ordered = JSON.stringify(ids);
  const protocol = nameProtocols[selection.kind];
  const body = protocol.request(
    JSON.stringify(selection.binding),
    ordered,
    assignment,
  );
  const path =
    assignment === undefined
      ? (`/v2/${protocol.plural}/names` as const)
      : (`/v2/${protocol.plural}/name` as const);
  const bytes = await transport.send(path, body);
  transport.guard();
  await cacheNames(db, selection, {
    reply: { ids: ordered, assignment, bytes },
    guard: transport.guard,
  });
  transport.guard();
}

/** Hold tag naming eligibility through the POST and its local cache commit.
 * @param db - Authoritative store for this selection.
 * @param view - Confirmed scope and live transport guard.
 * @param send - Final caller eligibility check, exact name POST and cache commit.
 * @returns Completion of the protected assignment.
 */
function sendTagName(
  db: IDBDatabase,
  view: ReturnType<typeof selection>,
  send: () => Promise<void>,
) {
  return withOrderNameLock(db, view, async () => {
    const { values } = await readCheckpoint(
      db,
      view.scope,
      [orderKey],
      undefined,
      true,
    );
    if (values[0] !== undefined) throw new PendingLibraryEdit();
    await send();
  });
}

/** Select one protocol for offline reads, missing-name lookups and explicit first assignments.
 * @param kind - Type of confirmed ID accepted by each operation.
 * @returns Operations bound to that type and its private cache namespace.
 */
export function privateNames(kind: NameSelection["kind"]) {
  const title = nameProtocols[kind].title;
  return {
    read: (db: IDBDatabase, binding: Binding, ids: readonly string[]) =>
      readNames(db, { kind, binding }, ids),
    refresh: async (
      db: IDBDatabase,
      session: ArticleSession,
      ids: readonly string[],
    ): Promise<void> => {
      const selected = pinned(session);
      selected.check();
      const selection = { kind, binding: selected.binding };
      const unique = [...new Set(ids)];
      const local = await readNames(db, selection, unique);
      const missing = unique.filter((id) => !local.has(id));
      selected.check();
      if (!missing.length) return;
      const transport = await articleTransport(
        selected,
        title + " lookup timed out.",
      );
      for (let i = 0; i < missing.length; i += batchSize)
        await fetchNames(db, transport, {
          selection,
          ids: missing.slice(i, i + batchSize),
        });
    },
    assign: async (
      db: IDBDatabase,
      session: ArticleSession,
      assignment: {
        id: string;
        name: string;
        beforeSend?: () => Promise<void>;
      },
    ): Promise<void> => {
      const { id, name, beforeSend } = assignment;
      const selected = pinned(session);
      const transport = await articleTransport(
        selected,
        title + " assignment timed out.",
      );
      // Another tab may change assignment eligibility while the cookie is checked.
      const send = async () => {
        if (beforeSend) await beforeSend();
        await fetchNames(db, transport, {
          selection: { kind, binding: selected.binding },
          ids: [id],
          assignment: name,
        });
      };
      if (kind !== "tag") return send();
      await sendTagName(db, selection(selected.binding, transport.guard), send);
    },
  };
}
