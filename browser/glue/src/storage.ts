/// <reference lib="dom" />

const aborted = "Transaction aborted";

/**
 * Open the authoritative store and yield to later schema upgrades.
 * @param name - Database name for this application.
 * @param blocked - Reports that an older connection must close.
 * @returns Open database connection.
 */
export function openStore(
  name: string,
  blocked: () => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onblocked = blocked;
    request.onerror = () => {
      reject(request.error ?? new Error("Open failed"));
    };
    request.onupgradeneeded = () => {
      request.result.createObjectStore("revisions");
      request.result.createObjectStore("rows");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
      };
      resolve(db);
    };
  });
}

/**
 * Read one scoped record, including opaque byte arrays returned by the core.
 * @param db - Open authoritative database.
 * @param scope - Independently selected storage namespace.
 * @param key - Record name within the namespace.
 * @returns Stored value, or undefined when absent.
 */
export function readRow(
  db: IDBDatabase,
  scope: readonly string[],
  key: string,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("rows");
    const read = tx.objectStore("rows").get([...scope, key]);
    tx.onabort = () => {
      reject(tx.error ?? new Error(aborted));
    };
    tx.oncomplete = () => {
      resolve(read.result as unknown);
    };
  });
}

/**
 * Publish a prepared write set only if its input generation is still current.
 * @param db - Open authoritative database.
 * @param scope - Independently selected storage namespace.
 * @param change - Atomic write set and input generation.
 * @param change.expected - Generation read before proposing this edit.
 * @param change.rows - Verified records to publish together.
 * @param change.remove - Scoped keys to delete in the same commit.
 * @param change.claim - Identity that must be unique across destination namespaces.
 * @param change.witness - Optional independently read scope that supplied evidence for the write.
 * @param change.witness.scope - Namespace of the evidence.
 * @param change.witness.generation - Generation observed while reading the evidence.
 * @param change.guard - Optional view-owned fence, checked immediately before staging writes.
 * @returns Committed generation and effective durability.
 */
export function commitRows(
  db: IDBDatabase,
  scope: readonly string[],
  change: {
    expected: number;
    rows: ReadonlyArray<readonly [string, unknown]>;
    remove?: readonly string[];
    claim?: string;
    witness?: { scope: readonly string[]; generation: number };
    guard?: () => void;
  },
): Promise<{ revision: number; durability: IDBTransactionDurability }> {
  return new Promise((resolve, reject) => {
    const { expected, rows } = change;
    if (!Number.isSafeInteger(expected + 1) || expected < 0) {
      throw new RangeError("Invalid storage generation");
    }
    const tx = db.transaction(["rows", "revisions"], "readwrite", {
      durability: "strict",
    });
    let cause: unknown;
    const revisions = tx.objectStore("revisions");
    const key = [...scope];
    const witness = change.witness
      ? revisions.get([...change.witness.scope])
      : undefined;
    const request = revisions.get(key);
    request.onsuccess = () => {
      try {
        change.guard?.();
        if (
          (request.result ?? 0) !== expected ||
          (witness && (witness.result ?? 0) !== change.witness?.generation)
        ) {
          throw new Error("Storage generation changed");
        }
        const store = tx.objectStore("rows");
        if (change.claim) store.add(true, ["claim", change.claim]);
        for (const id of change.remove ?? []) store.delete([...scope, id]);
        for (const [id, value] of rows) store.put(value, [...scope, id]);
        revisions.put(expected + 1, key);
      } catch (error) {
        cause = error;
        tx.abort();
      }
    };
    tx.onabort = () => {
      reject(cause instanceof Error ? cause : (tx.error ?? new Error(aborted)));
    };
    tx.oncomplete = () => {
      resolve({
        revision: expected + 1,
        durability: "durability" in tx ? tx.durability : "default",
      });
    };
  });
}

/**
 * Read a consistent generation and selected rows before starting Wasm work.
 * @param args - Database, namespace, row names and an optional shared read transaction on the same database.
 * @returns Records read at one database generation.
 */
export function readCheckpoint(
  ...args: [
    db: IDBDatabase,
    scope: readonly string[],
    keys: readonly string[],
    transaction?: IDBTransaction | undefined,
  ]
): Promise<{ generation: number; values: unknown[] }> {
  return new Promise((resolve, reject) => {
    const [db, scope, keys, transaction] = args;
    if (transaction && transaction.db !== db)
      throw Error("Checkpoint database changed");
    const tx = transaction ?? db.transaction(["rows", "revisions"]);
    const revision = tx.objectStore("revisions").get([...scope]);
    const rows = tx.objectStore("rows");
    const reads = keys.map((key) => rows.get([...scope, key]));
    tx.addEventListener("abort", () => {
      reject(tx.error ?? new Error(aborted));
    });
    tx.addEventListener("complete", () => {
      resolve({
        generation: (revision.result as number | undefined) ?? 0,
        values: reads.map((read) => read.result as unknown),
      });
    });
  });
}

/**
 * Request persistent storage and describe local-only data retention.
 * @param manager - Browser storage capability interface.
 * @returns Retention message and persistence grant.
 */
export async function storageCapability(
  manager: Partial<Pick<StorageManager, "persist">>,
) {
  const persistent = (await manager.persist?.()) ?? false;
  return {
    persistent,
    message: persistent
      ? "Persistent storage granted. Removing browser data deletes local-only work."
      : "Browser eviction or data removal can delete local-only work.",
  };
}
