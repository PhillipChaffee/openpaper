import {
  SupersededChoice,
  type Authority,
  type favoriteStore,
  type FavoriteRef,
} from "./favorite-store";
import { type favoriteIntents, type LocalIntent } from "./favorite-intents";
import { refOf, rowKey, type FavoriteRow } from "./favorite-local";

export type Choice = {
  value: boolean;
  failed: boolean;
  observed: Authority;
  saved?: LocalIntent | undefined;
  recovered?: boolean;
  replaces?: boolean;
};
type QueueView = {
  current: () => boolean;
  token: () => string | null;
  intent: () => number;
  consent: () => Promise<void>;
  optimistic: Map<string, Choice>;
  pending: () => void;
  committed: (recovered: boolean) => void;
  failed: () => void;
  superseded: () => void;
};
type Store = ReturnType<typeof favoriteStore>;
type Intents = ReturnType<typeof favoriteIntents>;
type PersistRequest = {
  view: QueueView;
  ref: FavoriteRef;
  choice: Choice;
  token: string | null;
  intent: number;
};

/** Serialize explicit local writes while allowing newer clicks to survive older completion.
 * @param store - Authoritative durable Favorites state for this replica.
 * @param intents - Exact local recovery records for interrupted writes.
 * @param view - Owning selection's consent and presentation callbacks.
 * @returns Choice enqueuing and the currently queued write boundary.
 */
export function favoriteChoiceQueue(
  store: Store,
  intents: Intents,
  view: QueueView,
) {
  let writes = Promise.resolve();
  let authority: (ref: FavoriteRef) => Authority = () => ({ revision: 0 });
  const enqueue = (ref: FavoriteRef, choice: Choice) => {
    const token = view.token();
    const intent = view.intent();
    const consent = view.consent();
    view.optimistic.set(rowKey(ref), choice);
    view.pending();
    writes = writes.then(async () => {
      await consent;
      await persistChoice(store, intents, { view, ref, choice, token, intent });
    });
  };
  return {
    observe(read: typeof authority) {
      authority = read;
    },
    choose(ref: FavoriteRef, value: boolean) {
      const token = view.token();
      const observed = token ? authority(ref) : { revision: 0 };
      const saved = token
        ? intents.save(token, ref, value, observed.revision)
        : undefined;
      const replaces = !saved && token ? intents.read(token, ref) : undefined;
      enqueue(ref, {
        value,
        failed: false,
        observed,
        saved: saved ?? replaces,
        replaces: !!replaces,
      });
    },
    recover(token: string, rows: FavoriteRow[], receipts: (string | null)[]) {
      for (const [index, row] of rows.entries()) {
        const ref = refOf(row.summary);
        if (view.optimistic.has(rowKey(ref))) continue;
        const saved = intents.read(token, ref);
        if (
          saved &&
          saved.id !== receipts[index] &&
          saved.revision === authority(ref).revision
        )
          enqueue(ref, {
            value: saved.value,
            observed: { revision: saved.revision },
            failed: false,
            saved,
            recovered: true,
          });
      }
    },
    settled: () => writes,
  };
}

/** Commit one choice only under its original live consent generation.
 * @param store - Authoritative durable store.
 * @param intents - Recoverable exact choices retained on this device.
 * @param request - Captured choice, original enrollment and current selection fence.
 * @param request.view - Owning selection's current state.
 * @param request.ref - Exact confirmed item generation.
 * @param request.choice - User's explicit optimistic choice.
 * @param request.token - Enrollment observed when clicked, if already hydrated.
 * @param request.intent - Consent transition revision captured by the click.
 */
async function persistChoice(
  store: Store,
  intents: Intents,
  request: PersistRequest,
) {
  const { view, ref, choice, token, intent } = request;
  if (
    !view.current() ||
    intent !== view.intent() ||
    (token && view.token() !== token)
  )
    return;
  const key = rowKey(ref);
  const forget = () => {
    if (view.optimistic.get(key) === choice) view.optimistic.delete(key);
  };
  const enrolled = view.token();
  if (!enrolled) {
    forget();
    return;
  }
  await persistEnrolledChoice(store, intents, {
    ...request,
    enrolled,
    key,
    forget,
  });
}

type EnrolledRequest = PersistRequest & {
  enrolled: string;
  key: string;
  forget: () => void;
};

/** Fence the durable write against both the live enrollment and any replacement marker.
 * @param store - Authoritative durable Favorites state.
 * @param intents - Scoped recoverable markers.
 * @param request - Captured explicit choice and its live selection callbacks.
 */
async function persistEnrolledChoice(
  store: Store,
  intents: Intents,
  request: EnrolledRequest,
) {
  const { view, ref, choice, token, intent, enrolled, key, forget } = request;
  const saved =
    choice.saved ??
    (token
      ? undefined
      : intents.save(enrolled, ref, choice.value, choice.observed.revision));
  const matches = () => !saved || intents.matches(enrolled, ref, saved);
  const superseded = () => matches() === false;
  if (superseded()) {
    forget();
    view.superseded();
    return;
  }
  const active = () =>
    view.current() && view.token() === enrolled && intent === view.intent();
  const check = () => {
    if (!active() || !matches()) throw Error("Favorites enrollment changed.");
  };
  try {
    await store.choose(
      enrolled,
      ref,
      choice.value,
      check,
      saved?.id,
      !choice.replaces,
      choice.observed,
    );
    if (!active()) return;
    forget();
    view.committed(!!choice.recovered);
  } catch (error) {
    if (error instanceof SupersededChoice || superseded()) {
      forget();
      view.superseded();
      return;
    }
    if (view.current() && view.optimistic.get(key) === choice) {
      choice.failed = true;
      view.failed();
    }
  }
}
