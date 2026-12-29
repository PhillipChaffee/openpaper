import { api, openLibrary, replay } from "./client";

// Register synchronously before initializing Wasm or opening IndexedDB.
api.runtime.onStartup.addListener(async () => {
  const { db } = await openLibrary();
  try {
    await replay(db);
  } finally {
    db.close();
  }
});
