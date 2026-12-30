/// <reference lib="webworker" />

import initializeStore from "../../../target/browser-store/openpaper_browser";
import { searchResources } from "./resources";
import { openStore } from "./storage";
import type { SearchReply, SearchRequest } from "./article-search-client";

const worker = self as unknown as DedicatedWorkerGlobalScope;

/**
 * Restore and scan the checkpoint in the worker's own database connection.
 * @param request - Selected database and replica, with one submitted query.
 * @returns Plain metadata, folders and matching identities, or a generic failure.
 */
async function search(request: SearchRequest): Promise<SearchReply> {
  try {
    await initializeStore();
    const db = await openStore(request.database, () => {});
    try {
      return {
        ok: true,
        result: await searchResources(db, request.binding, request.query),
      };
    } finally {
      db.close();
    }
  } catch {
    return { ok: false };
  }
}

worker.onmessage = async (event: MessageEvent<SearchRequest>) => {
  worker.postMessage(await search(event.data));
};
