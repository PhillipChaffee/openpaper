import { openLibrary, replay } from "./client.js";

// Register synchronously before initializing Wasm or opening IndexedDB.
(globalThis.browser ?? globalThis.chrome).runtime.onStartup.addListener(
  async () => {
    const { db } = await openLibrary();
    try {
      await replay(db);
    } finally {
      db.close();
    }
  },
);
