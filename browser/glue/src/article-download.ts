import { articleTransport, type ArticleSession } from "./article-transport";
import {
  applyResourcePage,
  prepareResourcePoll,
  readResources,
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
  for (let page = 0; page < maxPages; page++) {
    guard();
    const poll = await prepareResourcePoll(db, binding);
    guard();
    const frame = await send("/v2/changes", poll.body);
    guard();
    await applyResourcePage(db, { ...poll, frame }, guard);
    guard();
    const checkpoint = await readResources(db, binding);
    guard();
    if (checkpoint.position === checkpoint.highWater) return true;
  }
  return false;
}
