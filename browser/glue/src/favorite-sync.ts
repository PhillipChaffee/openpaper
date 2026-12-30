import { type ArticleSession } from "./article-transport";
import { favoriteStore } from "./favorite-store";
import { favoritesTransport, pinFavoriteSession } from "./favorites-transport";

const assignmentLimit = 8;
const pageLimit = 4;

/** Deliver one bounded Favorites pass for the originally selected active enrollment.
 * @param db - Reader database containing the durable Favorites queue and cursor.
 * @param request - Current browser identity and the owning view's cancellation fence.
 * @param token - Explicit opt-in generation captured by the caller.
 * @returns Complete, local-only for obsolete generations, partial for more work, or unsupported.
 */
export async function runFavoriteSync(
  db: IDBDatabase,
  request: ArticleSession,
  token: string,
): Promise<"complete" | "partial" | "unsupported" | "local-only"> {
  const selected = pinFavoriteSession(request);
  const store = favoriteStore(db, selected.binding);
  const checkEnrollment = async (expectedAfter?: number) => {
    selected.check();
    const view = await store.viewWithIntents([]);
    selected.check();
    if (view.token !== token) throw Error("Favorites enrollment changed");
    if (expectedAfter !== undefined && view.after !== expectedAfter)
      throw Error("Stale Favorites page");
    return view;
  };
  selected.check();
  const assignments = await store.pending(token, assignmentLimit);
  selected.check();
  const transport = await favoritesTransport({ ...selected, checkEnrollment });
  await checkEnrollment();
  selected.check();
  if (!transport) return "unsupported";
  const { guard, set, changes } = transport;
  guard();
  for (const assignment of assignments) {
    const entry = await set(assignment);
    guard();
    await store.confirm(token, assignment, entry, guard);
    guard();
  }
  let more = true;
  for (let page = 0; page < pageLimit && more; page++) {
    const { after } = await checkEnrollment();
    guard();
    const received = await changes(after);
    guard();
    await store.receive(token, received, guard);
    guard();
    more = received.more;
  }
  const { waiting, localOnly } = await checkEnrollment();
  guard();
  if (more || waiting > 0) return "partial";
  return localOnly ? "local-only" : "complete";
}
