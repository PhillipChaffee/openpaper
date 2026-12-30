import { valid_replica } from "./account-actions";
import type { ArticleSession } from "./article-transport";
import { pinPreferenceSession } from "./preference-transport";
import { readingPositionStore } from "./reading-position-store";
import { checkedRef, indexKey } from "./reading-position-store-records";
import {
  readingPositionTransport,
  type PositionRef,
  type PositionAssignment,
} from "./reading-position-transport";
import { csrfFor, SessionRejected } from "./session";

const assignmentLimit = 4;
type SyncOptions = {
  token: string;
  article?: PositionRef | undefined;
  closing?: PositionRef | undefined;
  verified?: (guard: () => void) => void;
  sameBurst?: () => boolean;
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

/** Use the original pinned selection to check durable consent before each network step.
 * @param selected - Pinned account and active view.
 * @param store - Durable consent and movement index.
 * @param token - Enrollment captured before the first read.
 * @returns A guard that also reports remaining queue depth.
 */
function enrollmentGuard(
  selected: ArticleSession,
  store: ReturnType<typeof readingPositionStore>,
  token: string,
) {
  return async () => {
    selected.check();
    const view = await store.view();
    selected.check();
    if (view.token !== token)
      throw Error("Reading position enrollment changed");
    return view;
  };
}

/** Deliver one bounded pass for the initially selected active position enrollment.
 * @param db - Reader database containing the durable movement queue.
 * @param request - Verified browser identity and owning view's cancellation fence.
 * @param options - Captured opt-in token and optional open text reference.
 * @param options.token - Explicit durable enrollment captured by the caller.
 * @param options.article - Independently verified exact open text and scalar length.
 * @param options.closing - Prefer saves for the just-closed article without a new lookup.
 * @param options.sameBurst - Continue promoted movements only until a new local burst starts.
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
  const { token } = options;
  const article =
    options.article === undefined ? undefined : checkedRef(options.article);
  const pinned = { ...options, article };
  selected.check();
  verifyScope(selected);
  const store = readingPositionStore(db, selected.binding);
  const checkEnrollment = enrollmentGuard(selected, store, token);
  const assignments = await store.pending(
    token,
    assignmentLimit,
    article ?? pinned.closing,
  );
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
  const conflict = await exchange(store, transport, { ...pinned, assignments });
  const { waiting } = await checkEnrollment();
  transport.guard();
  return { result: waiting > 0 ? "partial" : "complete", conflict };
}

/** Check the open article first and give its latest movement priority within the batch.
 * @param store - Durable assignments for the selected enrollment.
 * @param transport - Verified session and bounded position operations.
 * @param batch - Frozen assignments with the selected enrollment and opening.
 * @returns Whether the open article conflicted with newer authority.
 */
async function exchange(
  store: ReturnType<typeof readingPositionStore>,
  transport: NonNullable<Awaited<ReturnType<typeof readingPositionTransport>>>,
  batch: SyncOptions & { assignments: PositionAssignment[] },
) {
  const { token, article, verified, sameBurst, assignments } = batch;
  const preferred = article && indexKey(article);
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
  // The reducer can promote a later movement when its frozen predecessor is confirmed.
  // Spend the same bounded budget on that movement before older unrelated articles.
  for (let sent = 0; sent < assignmentLimit; ++sent) {
    const assignment = assignments.shift();
    if (!assignment) break;
    const entry = await set(assignment);
    guard();
    const confirmed = await store.confirm(token, assignment, entry, guard);
    guard();
    if (confirmed.pending && sameBurst?.())
      assignments.unshift(confirmed.pending);
    if (indexKey(assignment) === preferred) {
      conflict = confirmed.conflict;
      verified?.(guard);
    }
  }
  return conflict;
}
