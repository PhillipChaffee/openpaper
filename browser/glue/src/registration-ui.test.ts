import { expect, it, vi } from "vitest";
import { mountRegistration } from "./registration-ui";

const recovery = "A".repeat(43);
const phrase = "synthetic passphrase";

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
function ui() {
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

it("requires verified availability and opt-in, and removes abandoned fields", () => {
  const view = ui();
  expect(view.start.hidden).toBe(true);
  view.start.onclick();
  expect(view.template.content.cloneNode).not.toHaveBeenCalled();
  view.navigator.onLine = false;
  view.registration.setAvailable(true);
  expect(view.start.hidden).toBe(true);
  view.start.onclick();
  expect(view.template.content.cloneNode).not.toHaveBeenCalled();
  view.navigator.onLine = true;
  view.registration.setAvailable(true);
  expect(view.start.hidden).toBe(false);
  view.login.submit.disabled = true;
  view.registration.updateStart();
  expect(view.start.disabled).toBe(true);
  view.start.onclick();
  expect(view.template.content.cloneNode).not.toHaveBeenCalled();
  view.login.submit.disabled = false;
  view.registration.updateStart();
  view.login.secret.value = phrase;
  view.start.onclick();
  expect(view.login.form.hidden).toBe(true);
  expect(view.login.secret.value).toBe("");
  view.fill();
  view.cancel.onclick();
  expect(view.password.value).toBe("");
  expect(view.confirmation.value).toBe("");
  expect(view.login.form.hidden).toBe(false);
  expect(view.host.replaceChildren).toHaveBeenLastCalledWith();
  expect(view.start.hidden).toBe(false);
  expect(view.fetcher).not.toHaveBeenCalled();
});

it("validates the server's UTF-8 byte limits and password confirmation before any network call", async () => {
  const view = ui();
  view.registration.setAvailable(true);
  view.start.onclick();
  for (const [name, password, confirmation, expected] of [
    ["", phrase, phrase, "Username"],
    ["é".repeat(65), phrase, phrase, "Username"],
    ["reader", "é".repeat(5), "é".repeat(5), "Password"],
    ["reader", "é".repeat(513), "é".repeat(513), "Password"],
    ["reader", phrase, phrase + " different", "match"],
  ] as const) {
    view.fill(name, password, confirmation);
    await view.send();
    expect(view.login.status.value).toContain(expected);
    expect(view.password.value).toBe("");
    expect(view.confirmation.value).toBe("");
    expect(view.fetcher).not.toHaveBeenCalled();
  }
  view.fetcher.mockResolvedValueOnce(
    Response.json({ recovery_code: recovery }),
  );
  view.fill("é".repeat(64), "é".repeat(6));
  await view.send();
  expect(view.fetcher).toHaveBeenCalledOnce();
  expect(view.fetcher.mock.lastCall?.[1]?.body).toBe(
    JSON.stringify({ username: "é".repeat(64), password: "é".repeat(6) }),
  );
});

it("clears the password immediately, permits exactly one submission and displays one recovery code until acknowledgement", async () => {
  const view = ui();
  view.registration.setAvailable(true);
  view.start.onclick();
  view.fill();
  let reply: (value: Response) => void = () => {};
  view.fetcher.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      reply = resolve;
    }),
  );
  const pending = view.send();
  expect(view.password.value).toBe("");
  expect(view.confirmation.value).toBe("");
  expect(view.submit.disabled).toBe(true);
  expect(view.start.hidden).toBe(true);
  await view.send();
  expect(view.fetcher).toHaveBeenCalledOnce();
  reply(Response.json({ recovery_code: recovery }));
  await pending;
  expect(view.code.textContent).toBe(recovery);
  expect(view.recoveryPanel.hidden).toBe(false);
  expect(view.login.form.hidden).toBe(true);
  expect(view.store.setItem).not.toHaveBeenCalled();
  view.acknowledge.onclick();
  expect(view.code.textContent).toBe("");
  expect(view.login.form.hidden).toBe(false);
  expect(view.login.name.value).toBe("synthetic-reader");
  expect(view.login.status.value).toContain("Sign in");
  expect(view.host.replaceChildren).toHaveBeenLastCalledWith();
  expect(view.fetcher).toHaveBeenCalledOnce();
  expect(view.start.hidden).toBe(true);
});

it("handles failed or lost registration without presenting an unverifiable recovery value or retrying", async () => {
  const view = ui();
  for (const response of [
    new Response(null, { status: 409 }),
    new TypeError("synthetic network error"),
  ]) {
    view.registration.setAvailable(true);
    view.start.onclick();
    view.fill();
    if (response instanceof Error) view.fetcher.mockRejectedValueOnce(response);
    else view.fetcher.mockResolvedValueOnce(response);
    await view.send();
    expect(view.login.status.value).toContain("signing in");
    expect(view.code.textContent).toBe("");
    expect(view.login.form.hidden).toBe(false);
    expect(view.start.hidden).toBe(true);
  }
  expect(view.fetcher).toHaveBeenCalledTimes(2);
});

it("aborts stale or cancelled submissions and clears the recovery panel when the session changes", async () => {
  const view = ui();
  view.registration.setAvailable(true);
  view.start.onclick();
  view.fill();
  let reply: (value: Response) => void = () => {};
  view.fetcher.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      reply = resolve;
    }),
  );
  const pending = view.send();
  await Promise.resolve();
  view.cancel.onclick();
  await pending;
  expect(view.fetcher.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
  reply(Response.json({ recovery_code: recovery }));
  await Promise.resolve();
  expect(view.code.textContent).toBe("");
  expect(view.login.status.value).toContain("signing in");

  view.registration.setAvailable(true);
  view.start.onclick();
  view.fill();
  view.fetcher.mockResolvedValueOnce(
    Response.json({ recovery_code: recovery }),
  );
  await view.send();
  expect(view.code.textContent).toBe(recovery);
  view.registration.setAvailable(false);
  expect(view.code.textContent).toBe("");
  expect(view.login.form.hidden).toBe(false);
  expect(view.start.hidden).toBe(true);
});

it("retires an unsubmitted form when offline and clears one-time material on page exit", async () => {
  const view = ui();
  view.registration.setAvailable(true);
  view.start.onclick();
  view.fill();
  view.navigator.onLine = false;
  view.window.dispatchEvent(new Event("offline"));
  await view.send();
  expect(view.fetcher).not.toHaveBeenCalled();
  expect(view.password.value).toBe("");
  expect(view.confirmation.value).toBe("");
  expect(view.start.hidden).toBe(true);
  view.navigator.onLine = true;
  view.registration.setAvailable(true);
  view.start.onclick();
  view.fill();
  view.fetcher.mockResolvedValueOnce(
    Response.json({ recovery_code: recovery }),
  );
  await view.send();
  expect(view.code.textContent).toBe(recovery);
  view.window.dispatchEvent(new Event("pagehide"));
  expect(view.code.textContent).toBe("");
  expect(view.host.replaceChildren).toHaveBeenLastCalledWith();
});
