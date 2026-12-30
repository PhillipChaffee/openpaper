import { networkStep } from "./network-step";
import { registerAccount, RegistrationClosed, UsernameTaken } from "./session";

type Login = {
  form: HTMLFormElement;
  name: HTMLInputElement;
  secret: HTMLInputElement;
  submit: HTMLButtonElement;
  status: HTMLOutputElement;
};
const maxUsername = 128;
const minPassword = 12;
const maxPassword = 1024;
const encoder = new TextEncoder();
const loneSurrogate = /[\uD800-\uDFFF]/u;
const uncertain =
  "Account creation could not be confirmed. Try signing in with the credentials you chose.";
const unavailable =
  "The service is unavailable. Reconnect and reload the reader to create an account.";

/** Read the registration controls from an inert copy before adding it to the page.
 * @param fragment - Fresh registration and recovery elements.
 * @returns Controls owned by one registration attempt.
 */
function panelControls(fragment: DocumentFragment) {
  const form = fragment.querySelector<HTMLFormElement>("#session-register");
  const name = fragment.querySelector<HTMLInputElement>('[name="username"]');
  const secret = fragment.querySelector<HTMLInputElement>('[name="password"]');
  const confirmation = fragment.querySelector<HTMLInputElement>(
    '[name="confirmation"]',
  );
  const submit = fragment.querySelector<HTMLButtonElement>(
    "#session-register-submit",
  );
  const cancel = fragment.querySelector<HTMLButtonElement>(
    "#session-register-cancel",
  );
  const recovery = fragment.querySelector<HTMLElement>("#session-recovery");
  const code = fragment.querySelector<HTMLElement>("#session-recovery-code");
  const acknowledge = fragment.querySelector<HTMLButtonElement>(
    "#session-recovery-acknowledge",
  );
  if (
    !form ||
    !name ||
    !secret ||
    !confirmation ||
    !submit ||
    !cancel ||
    !recovery ||
    !code ||
    !acknowledge
  )
    throw Error("Missing registration controls.");
  return {
    form,
    name,
    secret,
    confirmation,
    submit,
    cancel,
    recovery,
    code,
    acknowledge,
    cancellation: new AbortController(),
    submitted: false,
  };
}

type Panel = ReturnType<typeof panelControls>;

/** Match the server's limits on UTF-8 bytes without changing the submitted values.
 * @param name - Entered username.
 * @param password - Entered password.
 * @param confirmation - Exact second entry of the password.
 * @returns Validation feedback with the appropriate field, when invalid.
 */
function validationProblem(
  name: string,
  password: string,
  confirmation: string,
) {
  const nameBytes = encoder.encode(name).length;
  const passwordBytes = encoder.encode(password).length;
  if (!nameBytes || nameBytes > maxUsername || loneSurrogate.test(name))
    return {
      field: "name" as const,
      message: "Username must contain 1–128 UTF-8 bytes.",
    };
  if (
    passwordBytes < minPassword ||
    passwordBytes > maxPassword ||
    loneSurrogate.test(password)
  )
    return {
      field: "secret" as const,
      message: "Password must contain 12–1,024 UTF-8 bytes.",
    };
  if (password !== confirmation)
    return { field: "secret" as const, message: "Passwords must match." };
  return undefined;
}

/** Retire all material held by this view, including pending registration work.
 * @param panel - Registration or recovery controls being removed.
 */
function retire(panel: Panel) {
  panel.cancellation.abort();
  panel.name.value = "";
  panel.secret.value = panel.confirmation.value = "";
  panel.code.textContent = "";
  panel.recovery.hidden = true;
}

type AttemptActions = {
  current: () => boolean;
  available: () => boolean;
  begin: () => void;
  back: (message: string, allowNewName?: boolean) => void;
  status: HTMLOutputElement;
};

/** Consume a single response, displaying its recovery factor only in the owning view.
 * @param panel - Active registration controls.
 * @param actions - Session-scoped state and navigation callbacks.
 * @param password - Validated password, cleared from the form before this call.
 */
async function submitRegistration(
  panel: Panel,
  actions: AttemptActions,
  password: string,
) {
  panel.submitted = true;
  panel.name.disabled =
    panel.secret.disabled =
    panel.confirmation.disabled =
    panel.submit.disabled =
      true;
  actions.begin();
  actions.status.value = "Creating your account…";
  const username = panel.name.value;
  try {
    const code = await networkStep(
      panel.cancellation.signal,
      async (signal) => {
        signal.throwIfAborted();
        if (!navigator.onLine) throw Error(unavailable);
        return registerAccount(username, password, signal);
      },
      uncertain,
    );
    if (!actions.current()) return;
    panel.form.remove();
    panel.code.textContent = code;
    panel.recovery.hidden = false;
    actions.status.value = "Account created. Save your recovery code.";
    panel.acknowledge.focus();
  } catch (error) {
    if (!actions.current()) return;
    if (error instanceof UsernameTaken) {
      actions.back(
        "That username is taken. Choose Create account to try another name or sign in.",
        true,
      );
    } else if (error instanceof RegistrationClosed) {
      actions.back(
        "Registration is closed on this server. Sign in with an existing account.",
      );
    } else actions.back(uncertain);
  }
}

/** Bind only this mounted copy, preventing repeats and retaining no password in the DOM.
 * @param panel - Visible account-creation form and recovery panel.
 * @param actions - Current session and form lifecycle callbacks.
 */
function bindPanel(panel: Panel, actions: AttemptActions) {
  panel.form.onsubmit = async (event) => {
    event.preventDefault();
    if (!actions.current() || panel.submitted) return;
    const password = panel.secret.value;
    const confirmation = panel.confirmation.value;
    panel.secret.value = panel.confirmation.value = "";
    if (!actions.available()) {
      actions.back(unavailable);
      return;
    }
    const problem = validationProblem(panel.name.value, password, confirmation);
    if (problem) {
      actions.status.value = problem.message;
      panel[problem.field].focus();
      return;
    }
    await submitRegistration(panel, actions, password);
  };
  panel.cancel.onclick = () => {
    actions.back(panel.submitted ? uncertain : "Signed out.");
  };
  panel.acknowledge.onclick = () => {
    if (!panel.recovery.hidden)
      actions.back("Account created. Sign in to your library.");
  };
}

/** Open a fresh form after explicit consent to register.
 * @param template - Inert packaged registration elements.
 * @param host - Visible region receiving the selected copy.
 * @param login - Sign-in controls temporarily hidden during creation.
 * @returns The newly mounted account-creation panel.
 */
function openPanel(
  template: HTMLTemplateElement,
  host: HTMLElement,
  login: Login,
) {
  const fragment = template.content.cloneNode(true) as DocumentFragment;
  const own = panelControls(fragment);
  login.form.hidden = true;
  login.secret.value = "";
  own.name.value = login.name.value;
  host.replaceChildren(fragment);
  own.name.focus();
  login.status.value = "Create an account on this server.";
  return own;
}

/** Find the optional registration outlet, present only in the standard reader.
 * @returns The start action and detached template when packaged.
 */
function registrationOutlet() {
  const start = document.querySelector<HTMLButtonElement>(
    "#session-create-account",
  );
  if (!start) return undefined;
  const template = document.querySelector<HTMLTemplateElement>(
    "#session-registration-controls",
  );
  const host = document.querySelector<HTMLElement>("#session-registration");
  if (!template || !host) throw Error("Missing registration template.");
  return { start, template, host };
}

/** Mount the optional first-run account creation action beside sign-in.
 * @param login - Existing sign-in controls and status indicator.
 * @returns Registration availability and login-action synchronization callbacks, when packaged.
 */
export function mountRegistration(login: Login) {
  const outlet = registrationOutlet();
  if (!outlet) return undefined;
  const { start, template, host } = outlet;
  let panel: Panel | undefined;
  let available = false;
  const updateStart = () => {
    start.hidden = !available || !navigator.onLine;
    start.disabled = start.hidden || login.submit.disabled;
  };
  const close = () => {
    if (!panel) return;
    retire(panel);
    panel = undefined;
    host.replaceChildren();
    login.form.hidden = false;
  };
  const setAvailable = (verified: boolean) => {
    available = verified;
    close();
    updateStart();
  };
  const back = (own: Panel, message: string) => {
    if (panel !== own) return;
    login.name.value = own.name.value;
    close();
    updateStart();
    login.status.value = message;
    login.name.focus();
  };
  start.onclick = () => {
    if (start.hidden || start.disabled || panel || !navigator.onLine) return;
    const own = openPanel(template, host, login);
    panel = own;
    bindPanel(own, {
      available: () => available && navigator.onLine,
      current: () => own === panel,
      begin: () => {
        available = false;
        updateStart();
      },
      back: (message, allowNewName) => {
        if (allowNewName && panel === own) available = true;
        back(own, message);
      },
      status: login.status,
    });
  };
  window.addEventListener("offline", () => {
    available = false;
    updateStart();
    if (panel?.recovery.hidden)
      back(panel, panel.submitted ? uncertain : unavailable);
  });
  window.addEventListener("pagehide", () => {
    setAvailable(false);
  });
  updateStart();
  return { setAvailable, updateStart };
}
