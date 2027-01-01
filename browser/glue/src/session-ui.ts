import { mountAccountPicker, type Controls } from "./account-picker";
import { stopAutomaticDownloads } from "./automatic-downloads";
import { stopFavorites } from "./favorite-controls";
import { mountListDensity, syncListDensity } from "./folio-preferences";
import {
  readingPositionControls,
  retireReadingPositions,
} from "./reading-position-controls";
import { mountRegistration } from "./registration-ui";
import {
  readerSession,
  sessionKey,
  sameGrant,
  sessionReplica,
  signIn,
  type SessionIdentity,
} from "./session";

/**
 * Resolve an element from the packaged reader's markup.
 * @param root - Parent that owns these controls.
 * @param selector - Known reader selector.
 * @param tag - Expected HTML tag.
 * @returns The required element.
 */
function element<K extends keyof HTMLElementTagNameMap>(
  root: ParentNode,
  selector: string,
  tag: K,
): HTMLElementTagNameMap[K] {
  const value = root.querySelector<HTMLElementTagNameMap[K]>(selector);
  if (value?.localName !== tag)
    throw Error("Missing session control " + selector);
  return value;
}

/** Retire the current selection before removing it during a session transition.
 * @param view - Region containing the account and its saved articles.
 */
function clearLibrary(view: HTMLElement) {
  const control = view.querySelector<HTMLInputElement>("#automatic-downloads");
  if (control) stopAutomaticDownloads(control);
  const checkbox = view.querySelector<HTMLInputElement>("#sync-favorites");
  const status = view.querySelector<HTMLOutputElement>("#favorites-status");
  if (checkbox && status) stopFavorites(checkbox, status);
  retireReadingPositions(view);
  view.replaceChildren();
}

/** Read the controls while they still belong to the template fragment.
 * @param fragment - Fresh library DOM before insertion into the reader.
 * @returns The visible account, article and transport controls.
 */
function libraryControls(fragment: DocumentFragment) {
  const picker = element(fragment, "select", "select");
  const status = element(fragment, "#replica-status", "output");
  const download = element(fragment, "#download-articles", "button");
  const downloadStatus = element(fragment, "#download-status", "output");
  const downloadNotice = fragment.querySelector<HTMLElement>(
    "#library-download-notice",
  );
  const articles = element(fragment, "section", "section");
  const items = element(fragment, "pre", "pre");
  const create = element(fragment, "#replica-create", "button");
  const panel = fragment.querySelector<HTMLElement>("#folder-recovery");
  const automatic = fragment.querySelector<HTMLInputElement>(
    "#automatic-downloads",
  );
  const checkbox = fragment.querySelector<HTMLInputElement>("#sync-favorites");
  const favoriteStatus =
    fragment.querySelector<HTMLOutputElement>("#favorites-status");
  return {
    picker,
    status,
    items,
    articles,
    create,
    folders: panel
      ? {
          panel,
          send: element(fragment, "#folder-send", "button"),
          status: element(fragment, "#folder-status", "p"),
        }
      : undefined,
    download,
    downloadStatus,
    downloadNotice,
    capture: fragment.querySelector<HTMLDetailsElement>("#article-capture"),
    receiver: fragment.querySelector<HTMLElement>("#extension-receiver"),
    automatic,
    favorites:
      checkbox && favoriteStatus
        ? { checkbox, status: favoriteStatus }
        : undefined,
    positions: readingPositionControls(fragment),
  };
}

/**
 * Mount fresh controls so callbacks from an old session cannot render into a new one.
 * @param db - Browser database.
 * @param view - Container for the current library.
 * @param selection - Active identity and session reconciliation callback, when available.
 * @param selection.current - Original session guard shared with saved copies.
 * @param selection.identity - Authenticated or explicitly offline selection.
 * @param selection.offline - A cached identity can reopen local data but cannot start a download.
 * @param selection.recheck - Reconcile an explicitly rejected session.
 */
async function showLibrary(
  db: IDBDatabase,
  view: HTMLElement,
  selection?: {
    current: () => boolean;
    identity: SessionIdentity;
    offline: boolean;
    recheck: () => Promise<void>;
  },
) {
  const identity = selection?.identity;
  const fragment = element(
    document,
    "#library-controls",
    "template",
  ).content.cloneNode(true) as DocumentFragment;
  const controls: Controls = libraryControls(fragment);
  controls.sessionCurrent = selection?.current;
  const { status } = controls;
  const notice = fragment.querySelector<HTMLElement>("#library-session-notice");
  if (notice)
    notice.textContent = selection?.offline
      ? "Offline. Reconnect to download articles."
      : "";
  view.replaceChildren(fragment);
  mountListDensity(view);
  try {
    const active = identity
      ? {
          local: await sessionReplica(db, identity),
          ...(selection.offline
            ? { identity: undefined, cachedIdentity: identity }
            : { identity, recheck: selection.recheck }),
          destination: {
            server: identity.server,
            account: identity.account,
            library: identity.library,
          },
        }
      : undefined;
    await mountAccountPicker(db, controls, active);
  } catch (error) {
    status.value = String(error);
  }
}

/**
 * Reflect a verified login or an explicitly offline reader in the session controls.
 * @param controls - Login, logout and status elements.
 * @param controls.form - Sign-in form.
 * @param controls.logout - Sign-out button.
 * @param controls.status - Session indicator.
 * @param identity - Identity resolved for this cookie or saved offline session.
 * @param state - Connectivity and verified grant for this reader.
 * @param state.offline - Whether the identity is cached.
 * @param state.canRevoke - Whether this device has the active session grant.
 */
function setStatus(
  controls: {
    form: HTMLFormElement;
    logout: HTMLButtonElement;
    status: HTMLOutputElement;
  },
  identity: SessionIdentity | null | undefined,
  state: { offline: boolean; canRevoke: boolean },
) {
  const { form, logout, status } = controls;
  const active = identity;
  const { offline, canRevoke } = state;
  form.hidden = canRevoke;
  logout.hidden = !canRevoke;
  logout.disabled = offline;
  status.value = active
    ? (offline ? "Offline saved account " : "Signed in as ") + active.account
    : offline
      ? "Service unavailable."
      : identity === null
        ? "Signed out."
        : "Server transport unconfigured.";
}

/**
 * Resolve the packaged session controls on initial application load.
 * @returns Session form and its related controls.
 */
function sessionControls() {
  const form = element(document, "#session-login", "form");
  const name = element(form, '[name="username"]', "input");
  const secret = element(form, '[name="password"]', "input");
  const submit = element(form, "button", "button");
  const logout = element(document, "#session-logout", "button");
  const status = element(document, "#session-status", "output");
  const view = element(document, "#session-library", "section");
  return { form, name, secret, submit, logout, status, view };
}

/**
 * Hide the previous library and recheck the cookie when a sibling tab signs in or out.
 * @param view - Current library and its device-local presentation controls.
 * @param refresh - Session reconciliation callback.
 */
function subscribe(view: HTMLElement, refresh: () => Promise<void>) {
  window.addEventListener("storage", (event) => {
    if (event.key === sessionKey) void refresh();
    else syncListDensity(view, event);
  });
}

/**
 * Resolve the cookie before exposing its library. A disconnected reader can
 * reopen the saved identity only after the connection fails.
 * @param db - Authoritative browser store.
 * @param controls - Session and library controls.
 * @param session - Revision and identity owned by the current session controls.
 * @param session.resolve - Verify the session before mounting its library.
 * @param session.invalidate - Retire the cache after an explicit service rejection.
 * @param session.current - Predicate that rejects superseded session reads.
 * @param session.setActive - Store the current identity before enabling logout.
 * @param session.setRegistration - Expose account creation only for a verified signed-out service.
 * @param session.recheck - Reconcile a session rejected by the article transport.
 */
async function reconcileSession(
  db: IDBDatabase,
  controls: ReturnType<typeof sessionControls>,
  session: {
    resolve: ReturnType<typeof readerSession>["resolve"];
    invalidate: boolean;
    current: () => boolean;
    setActive: (identity: SessionIdentity | null) => void;
    setRegistration: (available: boolean) => void;
    recheck: () => Promise<void>;
  },
) {
  const { current, setActive } = session;
  const { form, logout, status, view } = controls;
  clearLibrary(view);
  status.value = "Checking your session…";
  logout.hidden = true;
  let resolved;
  try {
    resolved = await session.resolve(current, session.invalidate);
  } catch (error) {
    if (current()) {
      clearLibrary(view);
      form.hidden = false;
      status.value =
        error instanceof Error
          ? error.message
          : "Could not verify this session.";
    }
    return;
  }
  if (!resolved || !current()) return;
  const { identity, offline, grant, standalone } = resolved;
  if (!sameGrant(grant)) {
    form.hidden = false;
    status.value =
      "Your session changed or browser storage is unavailable. Reload to verify it.";
    return;
  }
  const active = identity ?? null;
  setStatus(controls, identity, resolved);
  setActive(active);
  session.setRegistration(!offline && identity === null);
  if (active)
    await showLibrary(db, view, {
      current: () => current() && sameGrant(grant),
      identity: active,
      offline,
      recheck: session.recheck,
    });
  else if (standalone) await showLibrary(db, view);
}

/**
 * Connect the packaged reader's sign-in, sign-out and saved-library controls.
 * @param db - Authoritative browser store.
 */
export async function mountSession(db: IDBDatabase) {
  const controls = sessionControls();
  const { form, name, secret, submit, logout, status, view } = controls;
  const registration = mountRegistration(controls);
  let active: SessionIdentity | null = null;
  let revision = 0;
  const { resolve, signOut } = readerSession();
  const refresh = async (invalidate = false): Promise<void> => {
    const now = ++revision;
    active = null;
    registration?.setAvailable(false);
    const current = () => now === revision;
    await reconcileSession(db, controls, {
      resolve,
      invalidate,
      current,
      setActive: (identity) => {
        active = identity;
      },
      setRegistration: (available) => registration?.setAvailable(available),
      recheck: () => refresh(true),
    });
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (form.hidden || submit.disabled) return;
    submit.disabled = true;
    registration?.updateStart();
    clearLibrary(view);
    const password = secret.value;
    secret.value = "";
    try {
      await signIn(name.value, password);
      await refresh();
    } catch (error) {
      if (registration) await refresh();
      status.value = String(error);
    } finally {
      submit.disabled = false;
      registration?.updateStart();
    }
  };
  logout.onclick = async () => {
    if (!active) return;
    logout.disabled = true;
    clearLibrary(view);
    try {
      await signOut(active);
      await refresh();
    } catch (error) {
      await refresh();
      status.value = String(error);
    }
  };
  name.disabled = secret.disabled = submit.disabled = false;
  subscribe(view, refresh);
  await refresh();
}
