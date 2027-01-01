import { articleTransport, type ArticleSession } from "./article-transport";
import {
  applyResourcePage,
  prepareResourcePoll,
  readResources,
  ResourceCapacityError,
} from "./resources";

const maxPages = 64;
const timedOut = "Article download timed out.";

/**
 * Download confirmed plaintext pages using the browser cookie and exact saved
 * cursor. A stopped download retains each independently verified checkpoint.
 * @param db - Authoritative local reader store.
 * @param request - Selected device and liveness fence owned by the visible controls.
 * @returns True once the verified snapshot boundary has been reached.
 */
export async function downloadArticles(
  db: IDBDatabase,
  request: ArticleSession,
) {
  const { binding } = request;
  const { guard, send } = await articleTransport(request, timedOut);
  let retry: Awaited<ReturnType<typeof prepareResourcePoll>> | undefined;
  for (let page = 0; page < maxPages; page++) {
    guard();
    const poll = await prepareResourcePoll(db, binding);
    guard();
    if (
      retry &&
      (poll.expectedGeneration !== retry.expectedGeneration ||
        poll.expectedCursor !== retry.expectedCursor)
    )
      throw Error("V2 checkpoint changed");
    const body = retry?.body ?? poll.body;
    const frame = await send("/v2/changes", body);
    guard();
    try {
      await applyResourcePage(db, { ...poll, frame }, guard);
    } catch (error) {
      if (!(error instanceof ResourceCapacityError)) throw error;
      guard();
      retry = { ...poll, body: error.smallerPoll(body) };
      continue;
    }
    retry = undefined;
    guard();
    const checkpoint = await readResources(db, binding);
    guard();
    if (checkpoint.position === checkpoint.highWater) return true;
  }
  return false;
}
