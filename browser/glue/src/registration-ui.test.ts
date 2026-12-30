import { afterEach, expect, it, vi } from "vitest";
import { phrase, ui } from "./registration-ui-fixture";

const recovery = "A".repeat(43);

afterEach(() => vi.unstubAllGlobals());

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

it("allows a new choice after a taken name and explains closed registration", async () => {
  const view = ui();
  view.registration.setAvailable(true);
  view.start.onclick();
  view.fill();
  view.fetcher.mockResolvedValueOnce(new Response(null, { status: 409 }));
  await view.send();
  expect(view.login.status.value).toContain("username is taken");
  expect(view.start.hidden).toBe(false);
  view.start.onclick();
  expect(view.password.value).toBe("");
  expect(view.fetcher).toHaveBeenCalledOnce();
  view.fill("another-reader");
  view.fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await view.send();
  expect(view.login.status.value).toContain("Registration is closed");
  expect(view.start.hidden).toBe(true);
  expect(view.code.textContent).toBe("");
  expect(view.fetcher).toHaveBeenCalledTimes(2);
});

it("handles failed or lost registration without presenting an unverifiable recovery value or retrying", async () => {
  const view = ui();
  for (const response of [
    new Response(null, { status: 503 }),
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
