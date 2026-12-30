import type { Binding } from "./confirmed";
import type { searchResources } from "./resources";

export type SearchRequest = {
  database: string;
  binding: Binding;
  query: string;
};
export type SearchReply =
  | { ok: true; result: Awaited<ReturnType<typeof searchResources>> }
  | { ok: false };

/**
 * Read and search the checkpoint off the UI thread. The worker owns its
 * database and Wasm memory for one request, and is terminated on cancellation.
 * @param request - Selected database, replica and submitted query.
 * @param panel - The owning view; detaching it cancels the worker.
 * @param signal - Cancellation on a new submission or clear.
 * @returns Verified summaries, folders and matched IDs from one checkpoint.
 */
export function searchInWorker(
  request: SearchRequest,
  panel: HTMLElement,
  signal: AbortSignal,
): ReturnType<typeof searchResources> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL("./article-search-worker.js", import.meta.url),
      { type: "module" },
    );
    const canceled = () => {
      finish();
      reject(new Error("Search canceled"));
    };
    const detached = new MutationObserver(() => {
      if (!panel.isConnected) canceled();
    });
    const finish = () => {
      detached.disconnect();
      signal.removeEventListener("abort", canceled);
      worker.terminate();
    };
    const failed = () => {
      finish();
      reject(new Error("Offline search is unavailable"));
    };
    worker.onmessage = (event: MessageEvent<SearchReply>) => {
      if (!event.data.ok) {
        failed();
        return;
      }
      finish();
      resolve(event.data.result);
    };
    worker.onerror = worker.onmessageerror = failed;
    signal.addEventListener("abort", canceled, { once: true });
    detached.observe(panel.ownerDocument, { childList: true, subtree: true });
    if (signal.aborted || !panel.isConnected) {
      canceled();
      return;
    }
    try {
      worker.postMessage(request);
    } catch {
      failed();
    }
  });
}
