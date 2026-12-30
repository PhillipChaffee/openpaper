import { vi } from "vitest";
import { mountRegistration } from "./registration-ui";

export const phrase = "synthetic passphrase";

/** Represent one mounted control without a browser-owned secret store.
 * @returns Observable input or action.
 */
function field() {
  return {
    value: "",
    textContent: "",
    hidden: false,
    disabled: false,
    focus: vi.fn(),
  };
}

/** Build the named data fields shared by the registration fixture.
 * @returns Synthetic username, passwords, submit and recovery code controls.
 */
function registrationFields() {
  return {
    name: field(),
    password: field(),
    confirmation: field(),
    submit: field(),
    code: field(),
  };
}

/** Create observable form and recovery controls inside an inert template.
 * @returns Registration interactions and their mounted nodes.
 */
function registrationFixture() {
  const cancel = { ...field(), onclick: () => {} };
  const acknowledge = { ...field(), onclick: () => {} };
  const form = {
    ...field(),
    onsubmit: (event: { preventDefault: () => void }) => {
      event.preventDefault();
      return Promise.resolve();
    },
    remove: vi.fn(),
  };
  const fields = registrationFields();
  const { name, password, confirmation, submit, code } = fields;
  const recoveryPanel = { ...field(), hidden: true };
  const nodes = new Map<string, unknown>([
    ["#session-register", form],
    ['[name="username"]', name],
    ['[name="password"]', password],
    ['[name="confirmation"]', confirmation],
    ["#session-register-submit", submit],
    ["#session-register-cancel", cancel],
    ["#session-recovery", recoveryPanel],
    ["#session-recovery-code", code],
    ["#session-recovery-acknowledge", acknowledge],
  ]);
  const fragment = { querySelector: (selector: string) => nodes.get(selector) };
  const template = {
    content: {
      cloneNode: vi.fn(() => {
        name.disabled =
          password.disabled =
          confirmation.disabled =
          submit.disabled =
            false;
        return fragment;
      }),
    },
  };
  const send = () => form.onsubmit({ preventDefault: vi.fn() });
  const fill = (
    username = "synthetic-reader",
    secret = phrase,
    repeated = secret,
  ) => {
    name.value = username;
    password.value = secret;
    confirmation.value = repeated;
  };
  return {
    ...fields,
    cancel,
    acknowledge,
    recoveryPanel,
    template,
    send,
    fill,
  };
}

/** Mount the synthetic reader with an inert template and a signed-out login.
 * @returns Controls, connectivity and the active registration fixture.
 */
export function ui() {
  const login = {
    form: field(),
    name: field(),
    secret: field(),
    submit: field(),
    status: field(),
  };
  const start = { ...field(), onclick: () => {} };
  const panel = registrationFixture();
  const host = { replaceChildren: vi.fn() };
  const document = new Map<string, unknown>([
    ["#session-create-account", start],
    ["#session-registration-controls", panel.template],
    ["#session-registration", host],
  ]);
  const window = new EventTarget();
  const navigator = { onLine: true };
  const store = { setItem: vi.fn() };
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("document", {
    querySelector: (selector: string) => document.get(selector),
  });
  vi.stubGlobal("window", window);
  vi.stubGlobal("navigator", navigator);
  vi.stubGlobal("localStorage", store);
  vi.stubGlobal("sessionStorage", store);
  vi.stubGlobal("fetch", fetcher);
  const registration = mountRegistration(
    login as unknown as Parameters<typeof mountRegistration>[0],
  );
  if (!registration) throw Error("Missing synthetic registration controller.");
  return {
    ...panel,
    login,
    start,
    host,
    window,
    navigator,
    store,
    fetcher,
    registration,
  };
}
