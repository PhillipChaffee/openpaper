import { mountAccountPicker } from "./account-picker";
import {
  cacheKey,
  csrfFor,
  sessionKey,
  currentSession,
  knownService,
  sessionReplica,
  signIn,
  signOut,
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

/**
 * Recover only a saved identity whose device still owns the browser grant.
 * @returns Offline identity when a corresponding local grant exists.
 */
function savedIdentity() {
  const cached = JSON.parse(
    localStorage.getItem(cacheKey) ?? "null",
  ) as SessionIdentity | null;
  return cached && csrfFor(cached) ? cached : null;
}

/**
 * Distinguish rejected sessions from a disconnected local reader.
 * @returns Current session and connectivity state.
 */
async function readIdentity() {
  try {
    return { identity: await currentSession(), offline: false };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    const cached = savedIdentity();
    return {
      offline: true,
      identity: cached,
    };
  }
}

/**
 * Mount fresh controls so callbacks from an old session cannot render into a new one.
 * @param db - Browser database.
 * @param view - Container for the current library.
 * @param identity - Authenticated or explicitly offline selection.
 */
async function showLibrary(
  db: IDBDatabase,
  view: HTMLElement,
  identity?: SessionIdentity,
) {
  const fragment = element(
    document,
    "#library-controls",
    "template",
  ).content.cloneNode(true) as DocumentFragment;
  const picker = element(fragment, "select", "select");
  const status = element(fragment, "#replica-status", "output");
  const download = element(fragment, "#download-articles", "button");
  const downloadStatus = element(fragment, "#download-status", "output");
  const articles = element(fragment, "section", "section");
  const items = element(fragment, "pre", "pre");
  const create = element(fragment, "#replica-create", "button");
  view.replaceChildren(fragment);
  const active = identity
    ? {
        local: await sessionReplica(db, identity),
        identity,
        destination: {
          server: identity.server,
          account: identity.account,
          library: identity.library,
        },
      }
    : undefined;
  await mountAccountPicker(
    db,
    { picker, status, items, articles, create, download, downloadStatus },
    active,
  );
}

/**
 * Reflect a verified login or an explicitly offline reader in the session controls.
 * @param controls - Login, logout and status elements.
 * @param controls.form - Sign-in form.
 * @param controls.logout - Sign-out button.
 * @param controls.status - Session indicator.
 * @param identity - Identity resolved for this cookie or saved offline session.
 * @param offline - Whether the identity is cached.
 */
function setStatus(
  controls: {
    form: HTMLFormElement;
    logout: HTMLButtonElement;
    status: HTMLOutputElement;
  },
  identity: SessionIdentity | null | undefined,
  offline: boolean,
) {
  const { form, logout, status } = controls;
  const active = identity;
  const canRevoke = active && csrfFor(active);
  form.hidden = !!canRevoke;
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
 * @param refresh - Session reconciliation callback.
 */
function subscribe(refresh: () => Promise<void>) {
  window.addEventListener("storage", (event) => {
    if (event.key === sessionKey) void refresh();
  });
}

/**
 * Show the cached replica while checking the cookie, then keep the same view
 * when the server confirms its identity.
 * @param db - Authoritative browser store.
 * @param controls - Session and library controls.
 * @param current - Predicate that rejects superseded session reads.
 * @returns The identity resolved for this reconciliation.
 */
async function reconcileSession(
  db: IDBDatabase,
  controls: ReturnType<typeof sessionControls>,
  current: () => boolean,
) {
  const { form, logout, status, view } = controls;
  const grant = localStorage.getItem(sessionKey);
  view.replaceChildren();
  logout.hidden = true;
  const cached = savedIdentity();
  const cachedView = cached ? showLibrary(db, view, cached) : undefined;
  if (cached) setStatus({ form, logout, status }, cached, true);
  let resolved;
  try {
    resolved = await readIdentity();
  } catch (error) {
    if (current()) {
      view.replaceChildren();
      status.value = String(error);
    }
    return null;
  }
  const { identity, offline } = resolved;
  if (!current() || grant !== localStorage.getItem(sessionKey)) return null;
  const active = identity ?? null;
  if (!offline && identity !== undefined) {
    localStorage.setItem(cacheKey, JSON.stringify(active));
  }
  setStatus({ form, logout, status }, identity, offline);
  if (active && JSON.stringify(active) === JSON.stringify(cached))
    await cachedView;
  else if (active) await showLibrary(db, view, active);
  else view.replaceChildren();
  if (!active && !knownService() && (identity === undefined || offline))
    await showLibrary(db, view);
  return active;
}

/**
 * Connect the packaged reader's sign-in, sign-out and saved-library controls.
 * @param db - Authoritative browser store.
 */
export async function mountSession(db: IDBDatabase) {
  const controls = sessionControls();
  const { form, name, secret, submit, logout, status, view } = controls;
  let active: SessionIdentity | null = null;
  let revision = 0;
  const refresh = async () => {
    const now = ++revision;
    active = null;
    const current = () => now === revision;
    const identity = await reconcileSession(db, controls, current);
    if (current()) active = identity;
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    view.replaceChildren();
    const password = secret.value;
    secret.value = "";
    try {
      await signIn(name.value, password);
      await refresh();
    } catch (error) {
      status.value = String(error);
    } finally {
      submit.disabled = false;
    }
  };
  logout.onclick = async () => {
    if (!active) return;
    logout.disabled = true;
    view.replaceChildren();
    try {
      await signOut(active);
      await refresh();
    } catch (error) {
      await refresh();
      status.value = String(error);
    }
  };
  name.disabled = secret.disabled = submit.disabled = false;
  subscribe(refresh);
  await refresh();
}
