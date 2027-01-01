import type { Binding } from "./confirmed";
import type { searchResources } from "./resources";

export type SearchRequest = {
  database: string;
  binding: Binding;
  query: string;
};
export type SearchReply = WorkerReply<
  Awaited<ReturnType<typeof searchResources>>
>;
export type WorkerReply<Result> = { ok: true; result: Result } | { ok: false };
type WorkerScope = {
  panel: HTMLElement;
  signal: AbortSignal;
  current: () => boolean;
};
const unavailable = "Offline search is unavailable";

/** Check view ownership synchronously, even before mutation callbacks run.
 * @param scope - Owning panel and retirement state.
 * @param scope.panel - View that owns the request.
 * @param scope.signal - Cancellation while work is pending.
 * @param scope.current - Immediate fence for superseded selections.
 * @returns Whether a worker result may still be delivered.
 */
function ownsSearch({ panel, signal, current }: WorkerScope) {
  try {
    return !signal.aborted && panel.isConnected && current();
  } catch {
    return false;
  }
}

/** Start the module worker without exposing browser-specific errors.
 * @param url - Local packaged worker module.
 * @returns Independent search worker.
 */
function openSearchWorker(url: URL) {
  try {
    return new Worker(url, { type: "module" });
  } catch {
    throw Error(unavailable);
  }
}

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
  return runSearchWorker<Awaited<ReturnType<typeof searchResources>>>(
    new URL("./article-search-worker.js", import.meta.url),
    request,
    {
      panel,
      signal,
      current: () => true,
    },
  );
}

/** Run one read-only search and reject results after its view loses ownership.
 * @param url - Packaged dedicated worker module.
 * @param request - Scoped input transferred to the worker.
 * @param scope - Owning view, cancellation and synchronous retirement fence.
 * @returns Result from a live worker reply, including an explicit invalid-query result.
 */
export async function runSearchWorker<Result>(
  url: URL,
  request: unknown,
  scope: WorkerScope,
): Promise<Result> {
  const { panel, signal } = scope;
  const worker = openSearchWorker(url);
  return new Promise((resolve, reject) => {
    let finished = false;
    let detached: MutationObserver | undefined;
    const finish = () => {
      if (finished) return false;
      finished = true;
      detached?.disconnect();
      signal.removeEventListener("abort", canceled);
      worker.terminate();
      return true;
    };
    const canceled = () => {
      if (finish()) reject(new Error("Search canceled"));
    };
    const failed = () => {
      if (finish()) reject(new Error(unavailable));
    };
    const active = () => ownsSearch(scope);
    worker.onmessage = (event: MessageEvent<WorkerReply<Result> | null>) => {
      if (finished) return;
      if (!active()) {
        canceled();
        return;
      }
      if (event.data?.ok !== true || !Object.hasOwn(event.data, "result")) {
        failed();
        return;
      }
      finish();
      resolve(event.data.result);
    };
    worker.onerror = worker.onmessageerror = failed;
    try {
      detached = new MutationObserver(() => {
        if (!active()) canceled();
      });
      signal.addEventListener("abort", canceled, { once: true });
      detached.observe(panel.ownerDocument, { childList: true, subtree: true });
      if (!active()) {
        canceled();
        return;
      }
      worker.postMessage(request);
    } catch {
      failed();
    }
  });
}
