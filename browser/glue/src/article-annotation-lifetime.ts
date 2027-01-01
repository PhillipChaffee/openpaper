import type {
  AnnotationDelivery,
  AnnotationOutcome,
} from "./article-annotation-delivery-types";
import {
  articleAnnotationStore,
  type AnnotationCheckpoint,
  AnnotationCheckpointChanged,
} from "./article-annotation-store";
import { encode, type HighlightRef } from "./article-highlight-checkpoint";
import type { Binding } from "./confirmed";
import { replicaEvents, type Events } from "./replica-events";
import { replicaRevocations } from "./replica-revocations";
import {
  csrfFor,
  sameGrant,
  sessionKey,
  type SessionIdentity,
} from "./session";

export type AnnotationOpening = {
  db: IDBDatabase;
  binding: Binding;
  identity: SessionIdentity;
  verified: boolean;
  ref: HighlightRef;
  text: string;
  current: () => boolean;
  refresh: () => void;
  deliver: (options: AnnotationDelivery) => Promise<AnnotationOutcome>;
};

/** Bind displayed versions and their decisions to both verified storage rows.
 * @param left - Last displayed or committed checkpoint.
 * @param right - Freshly verified checkpoint.
 * @returns Whether the same versions are still eligible.
 */
export function sameCheckpoint(
  left: AnnotationCheckpoint,
  right: AnnotationCheckpoint,
) {
  return (
    left.generation === right.generation &&
    left.token === right.token &&
    left.image === right.image &&
    left.journal === right.journal
  );
}

const feature = "article-annotations";
const changed = "Article selection changed.";

/** Keep only an exact token withdrawal alive across closing or replacing a reader.
 * @param store - Store pinned to the original scope independently of the reader.
 * @param token - Enabled generation the user explicitly paused.
 * @returns Whether this withdrawal actually changed durable consent.
 */
async function revoke(store: AnnotationDelivery["store"], token: string) {
  let previous = -1;
  for (;;) {
    const saved = await store.read();
    if (saved.token !== token) return false;
    if (saved.generation <= previous) throw Error(changed);
    previous = saved.generation;
    try {
      await store.consent(previous, { op: "pause", token });
      return true;
    } catch (error) {
      if (!(error instanceof AnnotationCheckpointChanged)) throw error;
    }
  }
}

/** Compare the original replica, grant and article on every asynchronous boundary.
 * @param opening - Selection retained by the reader for this opening.
 * @returns Pinned inputs and a synchronous check of their continued ownership.
 */
function pin(opening: AnnotationOpening) {
  const { db, text } = opening;
  const selection = () =>
    encode({
      binding: opening.binding,
      identity: opening.identity,
      ref: opening.ref,
    });
  const original = selection();
  const { binding, identity, ref } = JSON.parse(original) as AnnotationOpening;
  const grant = localStorage.getItem(sessionKey);
  const csrf = csrfFor(identity);
  if (
    typeof csrf !== "string" ||
    !csrf ||
    identity.device !== binding.device ||
    identity.epoch !== binding.epoch ||
    identity.account !== binding.remote.account ||
    identity.library !== binding.remote.library ||
    identity.server !== binding.remote.server
  )
    throw Error(changed);
  const current = () => {
    try {
      return (
        sameGrant(grant) && opening.text === text && selection() === original
      );
    } catch {
      return false;
    }
  };
  return { db, binding, identity, ref, text, current };
}

/** Keep service I/O and publication under the same pass guard.
 * @param opening - Reader's delivery driver.
 * @param selection - Exact article and replica used by the store.
 * @param store - Creates a separate witness for this pass's streaming checks.
 * @returns Guarded delivery of one checked checkpoint and optional decision.
 */
function delivery(
  opening: AnnotationOpening,
  selection: ReturnType<typeof pin>,
  store: (guard: () => void) => AnnotationDelivery["store"],
) {
  const { binding, identity, ref, text } = selection;
  return async (
    pass: Pick<AnnotationDelivery, "checkpoint" | "decision" | "committed">,
    signal: AbortSignal,
    live: () => boolean,
  ) => {
    const check = () => {
      signal.throwIfAborted();
      if (!live()) throw Error(changed);
    };
    check();
    const outcome = await opening.deliver({
      ...pass,
      session: { binding, identity, signal, check },
      ref,
      text,
      store: store(check),
    });
    check();
    return outcome;
  };
}

/** Reuse one existing UUID-sized notification when a new marker will not fit.
 * Normal wakes cannot erase a pending withdrawal. An older token may never
 * replace a newer enrollment version. Only a durable transition releases it.
 * @param events - Notification slots scoped to this replica and article.
 * @returns Exact fallback markers and consent-aware wake operations.
 */
function articleNotices(events: ReturnType<typeof replicaEvents>) {
  const { key, enrollmentKey } = events;
  const active = (token: string) => "set:" + token.replaceAll("-", "");
  const withdrawn = (token: string) => "off:" + token.replaceAll("-", "");
  const mark = (token: string) => {
    for (const slot of [enrollmentKey, key]) {
      try {
        const current = localStorage.getItem(slot);
        if (current === withdrawn(token)) return;
        if (current?.startsWith("off:")) continue;
        if (
          slot === enrollmentKey &&
          (!current ||
            (current.startsWith("set:") && current !== active(token)))
        )
          continue;
        localStorage.setItem(slot, withdrawn(token));
        return;
      } catch {
        // A sibling may have only the ordinary notification key available.
      }
    }
  };
  return {
    ...events,
    backup: {
      mark,
      marked: (token: string) =>
        localStorage.getItem(enrollmentKey) === withdrawn(token) ||
        localStorage.getItem(key) === withdrawn(token),
    },
    enable(token: string) {
      try {
        localStorage.setItem(enrollmentKey, active(token));
      } catch {
        // IndexedDB still decides consent.
      }
    },
    notify() {
      try {
        if (!localStorage.getItem(key)?.startsWith("off:")) events.notify();
      } catch {
        // An unreadable slot may still contain a withdrawal.
      }
    },
    settled(token: string, changed: boolean) {
      if (changed) events.notify(true);
      try {
        if (localStorage.getItem(key) === withdrawn(token)) events.notify();
      } catch {
        // Exact obsolete markers cannot block another token.
      }
    },
  };
}

/** Pin the original article and grant before mounting. Only exact retirement
 * may write after the reader closes. Delivery stores also fence each transaction
 * against cancellation and withdrawal, independently of the transport.
 * @param opening - Reader-owned selection, public identity and body.
 * @param events - Reconnect and sibling checkpoint observers.
 * @param attached - Lifetime and panel ownership guard.
 * @returns Scoped subscriptions, withdrawal markers and guarded stores.
 */
export function annotationLifetime(
  opening: AnnotationOpening,
  events: Events,
  attached: () => boolean,
) {
  const selection = pin(opening);
  const { db, binding, ref, text, current } = selection;
  const guard = () => {
    if (!attached()) throw Error(changed);
  };
  const store = (check: () => void) =>
    articleAnnotationStore(db, binding, ref, text, check);
  const scope = [ref.item, String(ref.generation), ref.digest];
  const notifications = articleNotices(
    replicaEvents(binding, feature, { ...events, scope }),
  );
  const independent = () => store(() => {});
  const revocations = replicaRevocations(binding, feature, {
    scope,
    backup: notifications.backup,
    revoke: async (token) => {
      notifications.settled(token, await revoke(independent(), token));
    },
    notify: () => {
      // The marker already fences its token. A stale pause still wakes readers
      // to inspect it without changing the current enrollment version.
      notifications.notify();
    },
  });
  return {
    current,
    start(signal: AbortSignal) {
      notifications.start(signal);
      window.addEventListener(
        "storage",
        (event) => {
          if (event.key === sessionKey) attached();
        },
        { signal },
      );
    },
    notifications,
    revocations,
    store: store(guard),
    permitted(token: string) {
      const version = notifications.enrollmentVersion();
      return () =>
        navigator.onLine &&
        revocations.marked(token) === false &&
        version !== undefined &&
        notifications.enrollmentVersion() === version;
    },
    deliver: delivery(opening, selection, store),
  };
}
