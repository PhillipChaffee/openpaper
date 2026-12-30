import type { ArticleSession } from "./article-transport";
import { runFavoriteSync } from "./favorite-sync";
import { SessionRejected } from "./session";

const localOnly = "Favorites stay on this device.";
export const favoriteStatus = {
  localOnly,
  turnedOff: `${localOnly} Previously accepted server copies remain.`,
  unavailable: "Favorites sync is unavailable. Try again in Library settings.",
  localFailure: "Favorite kept on this device. Could not save the sync choice.",
  disableFailure:
    "Favorites sync stopped here. Could not save the change for other tabs.",
  pending: "Favorites pending. Reconnect or download articles to continue.",
  cachedPending: "Favorites pending. Reload online to sync this device.",
  pendingFor(verified: boolean) {
    return verified ? this.pending : this.cachedPending;
  },
  withLocalFailure(message: string, choices: Iterable<{ failed: boolean }>) {
    return [...choices].some(({ failed }) => failed)
      ? this.localFailure
      : message;
  },
};

type View = {
  verified: boolean;
  current: () => boolean;
  token: () => string | null;
  status: (message: string) => void;
  pendingMessage: () => string;
  refresh: () => Promise<void>;
};

/** Describe a bounded pass without exposing the service's response details.
 * @param result - Verified driver's completion state.
 * @returns Actionable feedback for the selected replica.
 */
function completion(result: Awaited<ReturnType<typeof runFavoriteSync>>) {
  if (result === "unsupported")
    return "This server does not support favorites sync. Choices are kept here.";
  if (result === "partial")
    return "More favorites pending. Download articles to continue.";
  if (result === "local-only")
    return "Favorites for deleted or replaced articles stay on this device.";
  return "Favorites synced.";
}

/** Deliver at most one pass at a time, retaining a new explicit trigger.
 * @param db - Selected replica's database.
 * @param session - Independently selected binding and authenticated device.
 * @param view - Live enrollment and presentation callbacks.
 * @returns Trigger and cancellation operations for the owning selection.
 */
export function favoriteDelivery(
  db: IDBDatabase,
  session: Pick<ArticleSession, "binding" | "identity">,
  view: View,
) {
  let pass: AbortController | undefined;
  let requested = false;
  const sync = () => {
    const token = view.token();
    if (!view.current() || !token) return;
    if (!view.verified || !navigator.onLine) {
      view.status(view.pendingMessage());
      return;
    }
    if (pass) {
      requested = true;
      return;
    }
    const controller = new AbortController();
    pass = controller;
    requested = false;
    void deliver(
      db,
      { ...session, token, signal: controller.signal },
      view,
    ).then(() => {
      pass = undefined;
      if (requested) sync();
    });
  };
  return {
    sync,
    abort() {
      requested = false;
      pass?.abort();
    },
  };
}

/** Finish one bounded delivery pass and refresh only its still-selected reader.
 * @param db - Authoritative Favorites store.
 * @param session - Fixed selection, consent generation and cancellation signal.
 * @param view - Reader's live consent and presentation callbacks.
 */
async function deliver(
  db: IDBDatabase,
  session: Pick<ArticleSession, "binding" | "identity"> & {
    token: string;
    signal: AbortSignal;
  },
  view: View,
) {
  const { token, signal, binding, identity } = session;
  const active = () =>
    view.current() && view.token() === token && !signal.aborted;
  const check = () => {
    if (!active()) throw Error("Favorites enrollment changed.");
  };
  try {
    view.status("Syncing favorites…");
    const result = await runFavoriteSync(
      db,
      { binding, identity, check, signal },
      token,
    );
    check();
    await view.refresh();
    check();
    view.status(completion(result));
  } catch (error) {
    if (active()) {
      await view.refresh();
      if (active())
        view.status(
          error instanceof SessionRejected
            ? "Favorites sync paused. Sign in again or reload to retry."
            : view.pendingMessage(),
        );
    }
  }
}
