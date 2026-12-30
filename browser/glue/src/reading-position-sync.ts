import { valid_replica } from "./account-actions";
import type { ArticleSession } from "./article-transport";
import { pinPreferenceSession } from "./preference-transport";
import { readingPositionStore } from "./reading-position-store";
import { checkedRef, indexKey } from "./reading-position-store-records";
import {
  readingPositionTransport,
  type PositionRef,
} from "./reading-position-transport";
import { csrfFor, SessionRejected } from "./session";

const assignmentLimit = 4;
type SyncOptions = {
  token: string;
  article?: PositionRef | undefined;
  verified?: (guard: () => void) => void;
};

/** Verify the caller's immutable session scope before touching the enrollment.
 * @param selected - Independently selected and pinned browser identity and replica.
 */
function verifyScope(selected: ArticleSession) {
  const { binding, identity } = selected;
  if (
    !valid_replica(binding.local, JSON.stringify(binding)) ||
    binding.remote.server !== identity.server ||
    binding.remote.account !== identity.account ||
    binding.remote.library !== identity.library ||
    binding.epoch !== identity.epoch ||
    binding.device !== identity.device
  )
    throw new SessionRejected("Sign in again to access this library.");
  const grant = csrfFor(identity);
  if (typeof grant !== "string" || !grant)
    throw Error("Sign in again to access this library.");
}

/** Deliver one bounded pass for the initially selected active position enrollment.
 * @param db - Reader database containing the durable movement queue.
 * @param request - Verified browser identity and owning view's cancellation fence.
 * @param options - Captured opt-in token and optional open text reference.
 * @param options.token - Explicit durable enrollment captured by the caller.
 * @param options.article - Independently verified exact open text and scalar length.
 * @param options.verified - Report a durable result for the active article before unrelated writes.
 * @returns Whether work remains and whether the open article's assignment conflicted.
 */
export async function runReadingPositionSync(
  db: IDBDatabase,
  request: ArticleSession,
  options: SyncOptions,
): Promise<{
  result: "complete" | "partial" | "unsupported";
  conflict: boolean;
}> {
  const selected = pinPreferenceSession(request);
  const { token, verified } = options;
  const article =
    options.article === undefined ? undefined : checkedRef(options.article);
  const preferred = article && indexKey(article);
  selected.check();
  verifyScope(selected);
  const store = readingPositionStore(db, selected.binding);
  const checkEnrollment = async () => {
    selected.check();
    const view = await store.view();
    selected.check();
    if (view.token !== token)
      throw Error("Reading position enrollment changed");
    return view;
  };
  const assignments = await store.pending(token, assignmentLimit, article);
  selected.check();
  if (!article && assignments.length === 0) {
    const { waiting } = await checkEnrollment();
    selected.check();
    return { result: waiting > 0 ? "partial" : "complete", conflict: false };
  }
  const transport = await readingPositionTransport(selected, checkEnrollment);
  await checkEnrollment();
  selected.check();
  if (!transport) return { result: "unsupported", conflict: false };
  const { guard, get, set } = transport;
  guard();
  const first = assignments[0];
  if (article && (!first || indexKey(first) !== preferred)) {
    const entry = await get(article);
    guard();
    await store.observe(token, article, entry, guard);
    guard();
    verified?.(guard);
  }
  let conflict = false;
  for (const assignment of assignments) {
    const entry = await set(assignment);
    guard();
    const confirmed = await store.confirm(token, assignment, entry, guard);
    guard();
    if (indexKey(assignment) === preferred) {
      conflict = confirmed.conflict;
      verified?.(guard);
    }
  }
  const { waiting } = await checkEnrollment();
  guard();
  return { result: waiting > 0 ? "partial" : "complete", conflict };
}
