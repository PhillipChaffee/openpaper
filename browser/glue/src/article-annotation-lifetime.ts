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

const radix = 36;
const width = Number.MAX_SAFE_INTEGER.toString(radix).length;
const hexadecimal = 16;

/** Encode the full UUID in 22 ASCII characters, leaving room for the storage
 * generation and mode in an existing 36-character notification slot.
 * @param token - Canonical UUID verified by the annotation store.
 * @returns Unpadded Base64 of the original 16 bytes.
 */
function noticeId(token: string) {
  const bytes = token
    .replaceAll("-", "")
    .replace(/[a-f0-9]{2}/gu, (pair) =>
      String.fromCharCode(Number.parseInt(pair, hexadecimal)),
    );
  return btoa(bytes).replace(/==$/u, "");
}

/** Distinct enrollments are ordered by their observed storage generation.
 * Matching tokens stay withdrawn across edits, regardless of generation.
 * @param raw - Contents of the scoped enrollment or ordinary notification slot.
 * @returns Exact consent notice, or no notice for an ordinary wake.
 */
function notice(raw: string | null) {
  if (raw === null) return null;
  if (!raw.startsWith("p:") && !raw.startsWith("a:")) return undefined;
  const [mode, revision, id, extra] = raw.split(":");
  const generation = Number.parseInt(revision ?? "", radix);
  if (
    !id ||
    extra !== undefined ||
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    revision !== generation.toString(radix).padStart(width, "0") ||
    !/^[A-Za-z0-9+/]{21}[AQgw]$/u.test(id)
  )
    throw Error(changed);
  return { paused: mode === "p", generation, id };
}

/** Preserve a checked pass when a delayed notification identifies the same
 * enrollment or withdraws only the previous one. Unknown changes fail closed.
 * @param token - Exact enabled UUID from the verified checkpoint.
 * @param before - Notification captured at the start of this pass.
 * @param after - Notification at this dispatch boundary.
 * @returns Whether the version still belongs to the same live pass.
 */
function sameEnrollment(
  token: string,
  before: string | null | undefined,
  after: string | null | undefined,
) {
  if (before === undefined || after === undefined) return false;
  if (before === after) return true;
  try {
    const current = notice(after);
    if (!current) return false;
    const id = noticeId(token);
    if (!current.paused) return current.id === id;
    return current.id !== id && current.id === notice(before)?.id;
  } catch {
    return false;
  }
}

/** Order withdrawals and activations in a full browser. Stale writers can
 * neither displace a newer token nor clean up its outstanding withdrawal.
 * @param events - Notification slots scoped to this replica and article.
 * @returns Exact fallback markers and consent-aware wake operations.
 */
function articleNotices(events: ReturnType<typeof replicaEvents>) {
  const { key, enrollmentKey } = events;
  const publish = (token: string, generation: number, paused: boolean) => {
    const id = noticeId(token);
    const revision = generation.toString(radix).padStart(width, "0");
    const value = (paused ? "p:" : "a:") + revision + ":" + id;
    for (const slot of paused ? [enrollmentKey, key] : [enrollmentKey]) {
      try {
        const current = notice(localStorage.getItem(slot));
        if (paused && slot === enrollmentKey && current === null) continue;
        if (current?.paused && current.id === id) return;
        if (current && current.id !== id && current.generation >= generation)
          return;
        localStorage.setItem(slot, value);
        return;
      } catch {
        // A sibling may have only the ordinary notification key available.
      }
    }
  };
  const marked = (slot: string, id: string) => {
    const current = notice(localStorage.getItem(slot));
    return current?.paused && current.id === id;
  };
  return {
    ...events,
    backup: {
      mark: (token: string, generation: number) => {
        publish(token, generation, true);
      },
      marked: (token: string) => {
        const id = noticeId(token);
        return !!(marked(enrollmentKey, id) || marked(key, id));
      },
    },
    enable(token: string, generation: number) {
      publish(token, generation, false);
    },
    notify() {
      try {
        if (!notice(localStorage.getItem(key))?.paused) events.notify();
      } catch {
        // An unreadable slot may still contain a withdrawal.
      }
    },
    settled(token: string, committed: boolean) {
      try {
        const id = noticeId(token);
        const latest = notice(localStorage.getItem(enrollmentKey));
        if (committed && (!latest || latest.id === id)) events.notify(true);
        if (marked(key, id)) events.notify();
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
        sameEnrollment(token, version, notifications.enrollmentVersion());
    },
    deliver: delivery(opening, selection, store),
  };
}
