/// <reference lib="webworker" />

import initialize, {
  article_summary_ranges,
} from "../../../target/browser-store/openpaper_browser";
import type { WorkerReply } from "./article-search-client";

const worker = self as unknown as DedicatedWorkerGlobalScope;
const unpairedSurrogate = /[\uD800-\uDFFF]/u;

/** Rank passages in the worker's own Wasm memory.
 * @param text - Exact source string sent by the live reader opening.
 * @returns Typed original ranges or a generic failure.
 */
async function summarize(text: unknown): Promise<WorkerReply<Uint32Array>> {
  try {
    if (typeof text !== "string" || unpairedSurrogate.test(text))
      return { ok: false };
    await initialize();
    return { ok: true, result: article_summary_ranges(text) };
  } catch {
    return { ok: false };
  }
}

worker.onmessage = async (event: MessageEvent<unknown>) => {
  worker.onmessage = null;
  worker.postMessage(await summarize(event.data));
};
