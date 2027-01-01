/// <reference lib="webworker" />

import initializeStore from "../../../target/browser-store/openpaper_browser";
import type { NotesReply, NotesRequest } from "./notes-library-client";
import { searchNotes } from "./notes-library-source";
import { openStore } from "./storage";

const worker = self as unknown as DedicatedWorkerGlobalScope;

/** Open and scan the local checkpoint independently of the reader window.
 * @param request - Complete selected scope and bounded page request.
 * @returns Verified matching rows, a generic failure or no further reply after a blocked open.
 */
async function search(request: NotesRequest): Promise<NotesReply | undefined> {
  const opening = { blocked: false };
  try {
    await initializeStore();
    const { database, binding, query, offset } = request;
    const db = await openStore(database, () => {
      if (!opening.blocked) {
        opening.blocked = true;
        worker.postMessage({ ok: false });
      }
    });
    try {
      if (opening.blocked) return undefined;
      return {
        ok: true,
        result: await searchNotes(db, { binding, query, offset }),
      };
    } finally {
      db.close();
    }
  } catch {
    return opening.blocked ? undefined : { ok: false };
  }
}

worker.onmessage = async (event: MessageEvent<NotesRequest>) => {
  const reply = await search(event.data);
  if (reply) worker.postMessage(reply);
};
