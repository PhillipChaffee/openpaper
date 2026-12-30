import type { ArticleSession } from "./article-transport";
import type { PositionOpening } from "./reading-position-opening";
import { runReadingPositionSync } from "./reading-position-sync";
import type { PositionRef } from "./reading-position-transport";
import { SessionRejected } from "./session";

const delay = 3_000;
const maxDelay = 15_000;

export const positionStatus = {
  local: "Reading positions stay on this device.",
  off: "Sync is off. Previously accepted server positions remain.",
  unavailable:
    "Reading position sync is unavailable. Try again in Library settings.",
  failed: "Position kept here. Could not save the sync choice.",
  disableFailed:
    "Sync stopped here. Could not save this change for other tabs.",
  pending:
    "Reading positions pending. Reconnect or download articles to retry.",
  lookupFailed:
    "Could not check reading positions. Download articles to retry.",
  offline: "Reading positions pending. Reconnect to sync.",
  offlineIdle: "Reading position sync is paused offline.",
  rejected: "Reading position sync paused. Sign in again or reload to retry.",
};

type View = {
  token: () => string | null;
  opening: () => PositionOpening | undefined;
  ready: () => Promise<void>;
  waiting: () => Promise<number>;
  online: () => boolean;
  status: (message: string) => void;
  changed: () => void;
};

type Result = Awaited<ReturnType<typeof runReadingPositionSync>>;

/** Describe the result of one bounded delivery pass.
 * @param result - Verified position driver outcome.
 * @returns Short status for the selected library.
 */
function completion(result: Result) {
  if (result.result === "unsupported")
    return "This server does not support reading position sync. Positions are kept here.";
  if (result.conflict)
    return "A newer server position won. Your local position is kept here.";
  if (result.result === "partial")
    return "More reading positions pending. Download articles to continue.";
  return "Reading positions synced.";
}

/** Finish a pass using the exact captured enrollment and opening.
 * @param db - Selected replica database.
 * @param session - Independently selected account and captured cancellation signal.
 * @param pass - Delivery's guarded opening and presentation callbacks.
 * @param pass.token - Exact selected enrollment generation.
 * @param pass.opening - Captured document connection, if any.
 * @param pass.closing - Prefer queued movements when returning to the library.
 * @param pass.sameBurst - A new movement already has its own trailing timer.
 * @param pass.view - Callbacks owned by the active library.
 */
async function deliver(
  db: IDBDatabase,
  session: Omit<ArticleSession, "check">,
  pass: {
    token: string;
    opening?: PositionOpening | undefined;
    closing?: PositionRef | undefined;
    view: View;
    sameBurst: () => boolean;
  },
) {
  const { token, opening, view } = pass;
  const active = () =>
    !session.signal?.aborted &&
    view.token() === token &&
    view.opening() === opening;
  const check = () => {
    if (!active()) throw Error("Reading position view changed.");
  };
  let verified: (() => void) | undefined;
  try {
    view.status("Syncing reading positions…");
    await view.ready();
    check();
    const result = await runReadingPositionSync(
      db,
      { ...session, check },
      {
        token,
        article: opening?.ref,
        closing: pass.closing,
        sameBurst: pass.sameBurst,
        verified: (guard) => {
          verified = guard;
        },
      },
    );
    check();
    if (result.result === "unsupported") opening?.withdraw();
    await opening?.refresh(token, !!verified, verified);
    check();
    view.changed();
    view.status(completion(result));
  } catch (error) {
    if (!active()) return;
    if (error instanceof SessionRejected) {
      opening?.withdraw();
      view.status(positionStatus.rejected);
      return;
    }
    await opening?.refresh(token, !!verified, verified).catch(() => {
      opening.withdraw();
    });
    if (active()) await reportQueue(view, active, true);
  }
}

/** Distinguish unsent movements from an idle queue when delivery is unavailable.
 * @param view - Selected preference presentation.
 * @param current - Enrollment and connectivity fence for the pending read.
 * @param online - Whether a service request failed while connected.
 */
async function reportQueue(
  view: View,
  current: () => boolean,
  online: boolean,
) {
  try {
    const waiting = await view.waiting();
    if (!current()) return;
    const pending = online ? positionStatus.pending : positionStatus.offline;
    const idle = online
      ? positionStatus.lookupFailed
      : positionStatus.offlineIdle;
    view.status(waiting > 0 ? pending : idle);
  } catch {
    if (current()) view.status(positionStatus.unavailable);
  }
}

/** Report offline consent while the same enrollment is still offline.
 * @param view - Selected library presentation and local storage operations.
 * @param token - Exact enrollment initiating this local read.
 * @returns Completion of the guarded status update.
 */
function reportOffline(view: View, token: string) {
  return reportQueue(
    view,
    () => view.token() === token && !view.online(),
    false,
  );
}

/** Bound a trailing save timer over a burst of deliberate movement.
 * @param sync - Explicit delivery at the end of the burst or its time limit.
 * @returns Scheduling and reset actions sharing one deadline.
 */
function movementThrottle(sync: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstMove: number | undefined;
  return {
    clear() {
      if (timer !== undefined) clearTimeout(timer);
      timer = firstMove = undefined;
    },
    schedule() {
      const now = Date.now();
      firstMove ??= now;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(
        sync,
        Math.max(0, Math.min(delay, firstMove + maxDelay - now)),
      );
    },
  };
}

/** Protect the pending message of a newer movement against replies to this burst.
 * @param view - Presentation and storage for the selected library.
 * @param sameBurst - Whether the movement revision is unchanged.
 * @returns View scoped to status changes for this request.
 */
function burstView(view: View, sameBurst: () => boolean): View {
  return {
    ...view,
    status: (message) => {
      if (sameBurst()) view.status(message);
    },
  };
}

/** Throttle sustained reading and coalesce explicit triggers during a single pass.
 * @param db - Authoritative browser database.
 * @param session - Pinned account and replica for transport verification.
 * @param view - Current consent, opening and status callbacks.
 * @returns Delivery scheduling, immediate trigger and cancellation operations.
 */
export function positionDelivery(
  db: IDBDatabase,
  session: Pick<ArticleSession, "binding" | "identity">,
  view: View,
) {
  let pass: AbortController | undefined;
  let requested: (() => void) | undefined;
  let movementRevision = 0;
  const sync = (closing?: PositionRef) => {
    throttle.clear();
    const token = view.token();
    if (!token) return;
    if (!view.online()) {
      void reportOffline(view, token);
      return;
    }
    if (pass) {
      requested = () => {
        sync(closing);
      };
      return;
    }
    const revision = movementRevision;
    const sameBurst = () => revision === movementRevision;
    pass = new AbortController();
    requested = undefined;
    void deliver(
      db,
      { ...session, signal: pass.signal },
      {
        token,
        opening: view.opening(),
        sameBurst,
        closing,
        view: burstView(view, sameBurst),
      },
    ).then(() => {
      pass = undefined;
      requested?.();
    });
  };
  const throttle = movementThrottle(sync);
  return {
    sync,
    move() {
      const token = view.token();
      if (!token) return;
      ++movementRevision;
      if (view.online()) {
        view.status(positionStatus.pending);
        throttle.schedule();
      } else void reportOffline(view, token);
    },
    abort() {
      throttle.clear();
      requested = undefined;
      pass?.abort();
    },
  };
}
