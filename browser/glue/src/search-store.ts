/// <reference lib="dom" />

import initialize, {
  BrowserQuery,
  library_key,
  search_keys,
} from "../../../target/search-browser/openpaper_search";

const maxGeneration = 0xffff_ffff;
const maxPage = 100;

type StoredDocument = { item: string; source: string; terms: string[] };
type Batch = {
  expected: number;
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
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => {
      const items = open.result.createObjectStore("docs", { keyPath: "item" });
      items.createIndex("terms", "terms", { multiEntry: true });
      open.result.createObjectStore("meta");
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
      transact(db, "readonly", (_tx, generation) => () => generation),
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
  begin: (tx: IDBTransaction, generation: number) => () => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["docs", "meta"], mode);
    let finish: () => T;
    let reason: unknown;
    const read = tx.objectStore("meta").get("generation");
    read.onsuccess = () => {
      try {
        finish = begin(tx, (read.result as number | undefined) ?? 0);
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
  const deleted = [...batch.deleted];
  const rows = batch.documents.map((source) => {
    const [item, terms] = JSON.parse(search_keys(source)) as [string, string[]];
    return { item, terms, source };
  });
  if (new Set(rows.map((row) => row.item)).size !== rows.length)
    throw new Error("Duplicate item in search batch");
  return transact(db, "readwrite", (tx, generation) => {
    if (expected !== generation || generation === maxGeneration)
      throw new Error("Stale or exhausted index generation");
    const docs = tx.objectStore("docs");
    if (rebuild) docs.clear();
    for (const id of deleted) docs.delete(id);
    for (const row of rows) docs.put(row);
    tx.objectStore("meta").put(generation + 1, "generation");
    return () => generation + 1;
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
    return await transact(db, "readonly", (tx, version) => {
      const after = cursor === undefined ? "" : plan.resume(version, cursor);
      const page: SearchPage = { hits: [] };
      let last = "";
      const index = tx.objectStore("docs").index("terms");
      const counts = plan
        .keys()
        .map((term) => ({ term, count: index.count(term) }));
      // IndexedDB executes requests in queue order within this read snapshot.
      const final = counts.at(-1);
      if (!final) throw new Error("Empty query plan");
      final.count.onsuccess = () => {
        const rarest = counts.reduce((best, next) =>
          best.count.result <= next.count.result ? best : next,
        );
        const read = index.openCursor(rarest.term);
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
                if (page.hits.length === limit) {
                  page.next = plan.cursor(version, last);
                  return;
                }
                page.hits.push(hit);
                last = row.item;
              }
            } catch {
              tx.abort();
              return;
            }
          }
          current.continue();
        };
      };
      return () => page;
    });
  } finally {
    plan.free();
  }
}
