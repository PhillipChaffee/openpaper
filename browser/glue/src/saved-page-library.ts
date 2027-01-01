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
      resolve(request.result);
    };
  });
}

/** Isolate optional reads from capture, replay and library creation.
 * @param read - Borrow the database and check liveness between reads or before rendering.
 * @returns Display data or null if opening or reading failed.
 */
export async function withSavedLibrary<T>(
  read: (db: IDBDatabase, active: () => boolean) => Promise<T>,
) {
  let db: IDBDatabase | null = null;
  const close = () => {
    db?.close();
    db = null;
  };
  try {
    db = await existingLibrary();
    if (!db) return null;
    db.onversionchange = close;
    db.onclose = () => {
      db = null;
    };
    const active = () => db !== null;
    const result = await read(db, active);
    return active() ? result : null;
  } catch {
    return null;
  } finally {
    close();
  }
}
