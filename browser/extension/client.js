import { openStore, readCheckpoint, commitRows } from "./storage.js";
import { initializeStore } from "./web.js";

import { sendNative } from "./native.js";
import { resumePages } from "./extension-capture.js";

export function replay(db, failed) {
  return navigator.locks.request("openpaper-extension-replay", () =>
    resumePages(db, failed, (draft) =>
      sendNative(draft, api.runtime.connectNative("org.openpaper.capture")),
    ),
  );
}

export const api = globalThis.browser ?? globalThis.chrome;

export async function openLibrary() {
  await initializeStore();
  const db = await openStore("openpaper-extension", () => {});
  try {
    const scope = ["extension-configuration"];
    const read = () => readCheckpoint(db, scope, ["library"]);
    const prior = await read();
    if (prior.values[0]) return { db, library: prior.values[0] };
    const library = "library:" + crypto.randomUUID();
    try {
      await commitRows(db, scope, {
        expected: 0,
        rows: [["library", library]],
      });
      return { db, library };
    } catch (error) {
      const winner = (await read()).values[0];
      if (!winner) throw error;
      return { db, library: winner };
    }
  } catch (error) {
    db.close();
    throw error;
  }
}
