import { runSearchWorker } from "./article-search-client";

const unavailable = "Offline summary is unavailable";
const unpairedSurrogate = /[\uD800-\uDFFF]/u;
const maxSourceBytes = 262144;
const maxPassageScalars = 480;
const pairWidth = 2;
const maxPassages = 4;

/** Count Unicode scalars without allocating an array of article characters.
 * @param text - Well-formed source text.
 * @returns Number of source scalars.
 */
function scalarLength(text: string): number {
  let length = text.length;
  for (const scalar of text) {
    if (scalar.length > 1) length--;
  }
  return length;
}

/** Check the worker boundary before the reader receives offsets.
 * @param result - Untrusted structured-clone reply value.
 * @param text - Exact well-formed source text.
 * @returns Whether every pair is bounded, distinct and safe to render.
 */
function validRanges(result: unknown, text: string): result is Uint32Array {
  if (
    !(result instanceof Uint32Array) ||
    result.length % pairWidth !== 0 ||
    result.length > maxPassages * pairWidth
  )
    return false;
  if (result.length === 0) return true;

  const sourceLength = scalarLength(text);
  const accepted: { start: number; end: number }[] = [];
  for (let index = 0; index < result.length; index += pairWidth) {
    const start = result[index];
    const end = result[index + 1];
    if (
      start === undefined ||
      end === undefined ||
      start >= end ||
      end > sourceLength ||
      end - start > maxPassageScalars ||
      accepted.some((earlier) => start < earlier.end && earlier.start < end)
    )
      return false;
    accepted.push({ start, end });
  }
  return true;
}

/** Rank original passages in a dedicated worker scoped to the live opening.
 * @param args - Verified article text, owning panel, cancellation signal and synchronous ownership check.
 * @returns Half-open Unicode scalar pairs in ranked order, including an empty successful result.
 * @throws A generic unavailable error for malformed text, failed workers, invalid replies or lost ownership.
 */
export async function summaryInWorker(
  ...args: [
    text: string,
    panel: HTMLElement,
    signal: AbortSignal,
    current: () => boolean,
  ]
): Promise<Uint32Array> {
  const [text, panel, signal, current] = args;
  const active = () => !signal.aborted && panel.isConnected && current();
  try {
    if (
      !active() ||
      typeof text !== "string" ||
      text.length > maxSourceBytes ||
      unpairedSurrogate.test(text) ||
      new TextEncoder().encode(text).length > maxSourceBytes
    ) {
      throw Error(unavailable);
    }
    const result = await runSearchWorker<unknown>(
      new URL("./article-summary-worker.js", import.meta.url),
      text,
      { panel, signal, current },
    );
    if (!active() || !validRanges(result, text)) throw Error(unavailable);
    return result;
  } catch {
    throw Error(unavailable);
  }
}
