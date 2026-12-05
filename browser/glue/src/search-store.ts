/// <reference lib="dom" />

import initialize, {
  BrowserQuery,
  library_key,
  item_key,
  search_keys,
} from "../../../target/search-browser/openpaper_search";

const maxGeneration = 0xffff_ffff;
const maxPage = 100;
const schemaVersion = 2;
const maxBatchItems = 10000;
const maxBatchCodeUnits = 33554432;
const chunkSize = 64;

type StoredDocument = { item: string; source: string; terms: string[] };
type Batch = {
  expected: string;
  rebuild: boolean;
  documents: readonly string[];
  deleted: readonly string[];
};
type Search = {
  text: string;
  field: "any" | "body" | "title" | "note";
  archived?: boolean;
  cursor?: string;
  limit: number;
};
type SearchPage = { hits: string[]; next?: string };

/**
 * Open a derived search database owned by one validated library.
 * @param library - Local library identity.
 * @returns The Rust-backed browser index.
 */
export async function openSearch(library: string) {
  await initialize();
  const name = "openpaper-search-v1/" + library_key(library);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(name, schemaVersion);
    open.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion === 0) {
        const items = open.result.createObjectStore("docs", {
          keyPath: "item",
        });
        items.createIndex("terms", "terms", { multiEntry: true });
        open.result.createObjectStore("meta");
      }
      open.transaction
        ?.objectStore("meta")
        .put(crypto.randomUUID().replaceAll("-", ""), "incarnation");
    };
    open.onerror = () => {
      reject(open.error ?? new Error("Index open failed"));
    };
    open.onsuccess = () => {
      open.result.onversionchange = () => {
        open.result.close();
      };
      resolve(open.result);
    };
  });
  return {
    close: () => {
      db.close();
    },
    generation: () =>
      transact(db, "readonly", (_tx, generation) => () => generation.token),
    indexRevision: (batch: Batch) => indexRevision(db, batch),
    query: (search: Search) => query(db, library, search),
  };
}

/**
 * Read the generation and enqueue dependent requests in its success callback.
 * @param db - Derived index database.
 * @param mode - Operation access mode.
 * @param begin - Starts requests and supplies the result after commit.
 * @returns Committed operation result.
 */
function transact<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  begin: (
    tx: IDBTransaction,
    generation: { token: string; version: number; tag: string },
  ) => () => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["docs", "meta"], mode);
    let finish: () => T;
    let reason: unknown;
    const incarnation = tx.objectStore("meta").get("incarnation");
    const read = tx.objectStore("meta").get("generation");
    read.onsuccess = () => {
      try {
        const version = (read.result as number | undefined) ?? 0;
        const tag = incarnation.result as string;
        finish = begin(tx, {
          version,
          tag,
          token: tag + ":" + String(version),
        });
      } catch (error) {
        reason = error;
        tx.abort();
      }
    };
    tx.onabort = () => {
      reject(
        reason instanceof Error
          ? reason
          : (tx.error ??
              new Error(
                typeof reason === "string"
                  ? reason
                  : "Index transaction aborted",
              )),
      );
    };
    tx.oncomplete = () => {
      resolve(finish());
    };
  });
}

/**
 * Precompute Rust lookup keys and publish a batch against its input generation.
 * @param db - Derived index database.
 * @param batch - Immutable source strings, deletions and expected generation.
 * @returns New committed generation.
 */
async function indexRevision(db: IDBDatabase, batch: Batch) {
  const { expected, rebuild } = batch;
  if (
    batch.documents.length + batch.deleted.length > maxBatchItems ||
    batch.documents.reduce((size, source) => size + source.length, 0) >
      maxBatchCodeUnits
  )
    throw new RangeError("Search batch too large");
  const deleted = batch.deleted.map(item_key);
  const rows = batch.documents.map((source) => {
    const [item, terms] = JSON.parse(search_keys(source)) as [string, string[]];
    return { item, terms, source };
  });
  if (new Set(rows.map((row) => row.item)).size !== rows.length)
    throw new Error("Duplicate item in search batch");
  return transact(db, "readwrite", (tx, generation) => {
    if (expected !== generation.token || generation.version === maxGeneration)
      throw new Error("Stale or exhausted index generation");
    const docs = tx.objectStore("docs");
    if (rebuild) docs.clear();
    for (const id of deleted) docs.delete(id);
    for (const row of rows) docs.put(row);
    tx.objectStore("meta").put(generation.version + 1, "generation");
    return () => generation.tag + ":" + String(generation.version + 1);
  });
}

/**
 * Stream candidates in stable primary-key order from one read snapshot.
 * @param db - Derived index database.
 * @param library - Bound library.
 * @param search - Literal query, filters and optional continuation.
 * @returns Serialized Rust search hits and an opaque cursor.
 */
async function query(db: IDBDatabase, library: string, search: Search) {
  const { limit, cursor } = search;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxPage)
    throw new RangeError("Invalid page size");
  const plan = new BrowserQuery(
    library,
    search.text,
    search.field,
    search.archived,
  );
  try {
    const state: ScanState = {
      limit,
      token: "",
      after: "",
      term: "",
      last: "",
      page: { hits: [] },
      more: false,
    };
    do {
      await transact(db, "readonly", (tx, checkpoint) => {
        if (state.token && state.token !== checkpoint.token)
          throw new Error("Search index changed during scan");
        const index = tx.objectStore("docs").index("terms");
        if (state.token) readChunk(index, plan, state);
        else {
          state.token = checkpoint.token;
          state.after =
            cursor === undefined ? "" : plan.resume(state.token, cursor);
          const counts = plan
            .keys()
            .map((term) => ({ term, request: index.count(term) }));
          const final = counts.at(-1);
          if (!final) throw new Error("Empty query plan");
          final.request.onsuccess = () => {
            state.term = counts.reduce((best, next) =>
              best.request.result <= next.request.result ? best : next,
            ).term;
            readChunk(index, plan, state);
          };
        }
        return () => undefined;
      });
    } while (state.more);
    return state.page;
  } finally {
    plan.free();
  }
}

type ScanState = {
  limit: number;
  token: string;
  after: string;
  term: string;
  last: string;
  page: SearchPage;
  more: boolean;
};

/** Read a bounded candidate slice and release the transaction for waiting writers.
 * @param index - Candidate posting lists.
 * @param plan - Validated shared search engine.
 * @param state - Continuation of the current scan.
 */
function readChunk(index: IDBIndex, plan: BrowserQuery, state: ScanState) {
  const after = state.after;
  let examined = 0;
  state.more = false;
  const read = index.openCursor(state.term);
  read.onsuccess = () => {
    const current = read.result;
    if (!current) return;
    if (current.primaryKey < after) {
      current.continuePrimaryKey(current.key, after);
      return;
    }
    if (current.primaryKey !== after) {
      const row = current.value as StoredDocument;
      try {
        const hit = plan.evaluate(row.source);
        if (hit !== undefined) {
          if (state.page.hits.length === state.limit) {
            state.page.next = plan.cursor(state.token, state.last);
            return;
          }
          state.page.hits.push(hit);
          state.last = row.item;
        }
      } catch {
        index.objectStore.transaction.abort();
        return;
      }
      state.after = row.item;
      examined++;
      if (examined === chunkSize) {
        state.more = true;
        return;
      }
    }
    current.continue();
  };
}
