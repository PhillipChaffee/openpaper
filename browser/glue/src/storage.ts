/// <reference lib="dom" />

const aborted = "Transaction aborted";
const invalidCheckpoint = "Invalid stored checkpoint";
type ExpectedRows = ReadonlyArray<readonly [string, string | undefined]>;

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

type Change = {
  expected: number;
  conflict?: Error;
  witnessConflict?: Error;
  strict?: boolean;
  expectedRows?: ExpectedRows;
  rows: ReadonlyArray<readonly [string, unknown]>;
  remove?: readonly string[];
  claim?: string;
  witness?: { scope: readonly string[]; generation: number };
  guard?: () => void;
};

/**
 * Publish a prepared write set only if its input generation is still current.
 * @param db - Open authoritative database.
 * @param scope - Independently selected storage namespace.
 * @param change - Atomic write set and input generation.
 * @param change.expected - Generation read before proposing this edit.
 * @param change.conflict - Optional caller-owned error identifying this write losing its comparison.
 * @param change.witnessConflict - Optional error specific to a changed witness when the target generation still matches. Defaults to the ordinary conflict.
 * @param change.strict - Reject malformed stored revisions inside the write transaction.
 * @param change.expectedRows - Exact input strings, with undefined for absence. A mismatch at the same generation rejects as an invalid checkpoint.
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
  change: Change,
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
    const strict = change.strict ?? false;
    const witness = change.witness
      ? generationRequest(revisions, [...change.witness.scope], strict)
      : undefined;
    const matches =
      change.expectedRows &&
      compareRows(tx.objectStore("rows"), scope, change.expectedRows);
    const generation = generationRequest(revisions, key, strict);
    generation.request.onsuccess = () => {
      try {
        change.guard?.();
        const conflict = () =>
          change.conflict ?? new Error("Storage generation changed");
        if (generation.value() !== expected) throw conflict();
        if (witness && witness.value() !== change.witness?.generation)
          throw change.witnessConflict ?? conflict();
        if (matches && !matches()) throw Error(invalidCheckpoint);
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

/** Queue the strict row reads before the generation request that stages the write.
 * @param store - Rows store in the active write transaction.
 * @param scope - Namespace of the prepared write.
 * @param expected - Opaque strings or missing keys from its input snapshot.
 * @returns Comparison to evaluate after the generation request succeeds.
 */
function compareRows(
  store: IDBObjectStore,
  scope: readonly string[],
  expected: ExpectedRows,
) {
  const matches = expected.map(([key, value]) => {
    const read = checkpointValue(store, [...scope, key], true);
    return () => read() === value;
  });
  return () => matches.every((match) => match());
}

/** Read the exact revision and distinguish a missing key from every damaged stored type.
 * @param store - Revisions store participating in the read or commit transaction.
 * @param key - Complete article namespace.
 * @param strict - Validate every present generation as a nonnegative safe integer.
 * @returns IndexedDB request and its decoded result once the request succeeds.
 */
function generationRequest(
  store: IDBObjectStore,
  key: string[],
  strict: boolean,
) {
  if (!strict) {
    const request = store.get(key);
    return {
      request,
      value: () => (request.result as number | undefined) ?? 0,
    };
  }
  const request = store.getAll(key, 1);
  return {
    request,
    value: () => {
      const values = request.result as unknown[];
      if (!values.length) return 0;
      const generation = values[0];
      if (
        typeof generation !== "number" ||
        !Number.isSafeInteger(generation) ||
        generation < 0
      )
        throw Error("Invalid storage generation");
      return generation;
    },
  };
}

/** Retain the distinction between absent rows and invalid stored values for strict readers.
 * @param store - Store participating in the shared read transaction.
 * @param key - Exact compound key within that store.
 * @param strict - Reject an explicitly stored undefined.
 * @returns Accessor for use once the queued read has succeeded.
 */
function checkpointValue(
  store: IDBObjectStore,
  key: string[],
  strict: boolean,
) {
  if (!strict) {
    const request = store.get(key);
    return () => request.result as unknown;
  }
  const request = store.getAll(key, 1);
  return () => {
    const values = request.result as unknown[];
    if (values.length && values[0] === undefined)
      throw Error(invalidCheckpoint);
    return values[0];
  };
}

/**
 * Read a consistent generation and selected rows before starting Wasm work.
 * @param args - Database, namespace, row names and an optional shared read transaction on the same database, and strict validation of stored values.
 * @returns Records read at one database generation.
 */
export function readCheckpoint(
  ...args: [
    db: IDBDatabase,
    scope: readonly string[],
    keys: readonly string[],
    transaction?: IDBTransaction | undefined,
    strict?: boolean,
  ]
): Promise<{ generation: number; values: unknown[] }> {
  return new Promise((resolve, reject) => {
    const [db, scope, keys, transaction, strict = false] = args;
    if (transaction && transaction.db !== db)
      throw Error("Checkpoint database changed");
    const tx = transaction ?? db.transaction(["rows", "revisions"]);
    const revision = generationRequest(
      tx.objectStore("revisions"),
      [...scope],
      strict,
    );
    const rows = tx.objectStore("rows");
    const reads = keys.map((key) =>
      checkpointValue(rows, [...scope, key], strict),
    );
    tx.addEventListener("abort", () => {
      reject(tx.error ?? new Error(aborted));
    });
    tx.addEventListener("complete", () => {
      try {
        resolve({
          generation: revision.value(),
          values: reads.map((read) => read()),
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(invalidCheckpoint));
      }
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
