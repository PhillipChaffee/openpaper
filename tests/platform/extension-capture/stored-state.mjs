// Read the already published capture records without running library initialization or replay.
export async function readStoredCaptures() {
  const { readRow } = await import("./storage.js");
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("openpaper-extension");
    request.onupgradeneeded = () => request.transaction.abort();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const decode = (bytes) => JSON.parse(new TextDecoder().decode(bytes)).payload;
  const decodeReceipt = (bytes) => {
    if (!(bytes instanceof Uint8Array)) throw new Error("Unconfirmed capture");
    return { receipt: decode(bytes).Receipt, receiptBytes: Array.from(bytes) };
  };
  try {
    const keys = await new Promise((resolve, reject) => {
      const tx = db.transaction("rows");
      const read = tx.objectStore("rows").getAllKeys();
      tx.oncomplete = () => resolve(read.result);
      tx.onabort = () => reject(tx.error);
    });
    const outbox = await Promise.all(
      keys
        .filter((key) => key[0] === "extension-outbox" && key[2] === "pending")
        .map(async (key) => ({
          capture: key[1],
          ...decodeReceipt(await readRow(db, key.slice(0, 2), key[2])),
        })),
    );
    const published = await Promise.all(
      keys
        .filter((key) => key[0] === "library" && key[2]?.startsWith("capture/"))
        .map(async (key) => {
          const scope = key.slice(0, 2);
          const intake = await readRow(db, scope, key[2]);
          const manifest = decode(intake.begin).Capture.Begin;
          const blob = await readRow(
            db,
            scope,
            "blob/" + manifest.payload.blob,
          );
          return {
            key,
            manifest,
            text: await blob.text(),
            ...decodeReceipt(intake.receipt),
          };
        }),
    );
    return {
      library: await readRow(db, ["extension-configuration"], "library"),
      outbox,
      published,
    };
  } finally {
    db.close();
  }
}
