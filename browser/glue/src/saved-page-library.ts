/** Open only the existing extension schema. Abort first use before any database is committed.
 * @returns A connection owned by the reader, or null if storage is unavailable.
 */
function existingLibrary(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    const request = indexedDB.open("openpaper-extension", 1);
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onerror = () => {
      resolve(null);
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

/** Isolate optional reads from capture, replay and library creation.
 * @param read - Verified read that borrows the connection until it settles.
 * @returns Display data or null if opening or reading failed.
 */
export async function withSavedLibrary<T>(
  read: (db: IDBDatabase) => Promise<T>,
) {
  let db: IDBDatabase | null = null;
  try {
    db = await existingLibrary();
    return db ? await read(db) : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
