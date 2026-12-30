import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { mountSession } from "./session-ui";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { cacheKey, sessionKey } from "./session";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
await initializeStore({ module_or_path: browserStoreBinary() });
const { mount } = vi.hoisted(() => ({ mount: vi.fn() }));
vi.mock("./account-picker", () => ({ mountAccountPicker: mount }));
const u = "11111111-1111-4111-8111-111111111111";
const signedOut = "Signed out.";

/** Hold one session response until the test releases it.
 * @returns A pending response and its completion callback.
 */
function deferredResponse() {
  let respond: (response: Response) => void = () => {};
  const pending = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  return { pending, respond };
}
const identity = {
  server: "server:" + u,
  account: "account:" + u,
  library: "library:" + u,
  epoch: "incarnation:" + u,
  device: "device:" + u,
};
const destination = {
  server: identity.server,
  account: identity.account,
  library: identity.library,
};

/** Create one observable synthetic field for the reader session.
 * @param localName - Expected HTML element name.
 * @returns Small mutable field with browser-like defaults.
 */
function node(localName: string) {
  return { localName, value: "", hidden: false, disabled: false };
}

/** Construct controls from the packaged reader form for interaction and timing tests.
 * @returns Mock form and observable account controls.
 */
function controls() {
  const input = node("input"),
    secret = node("input"),
    submit = node("button");
  const form = {
    ...node("form"),
    onsubmit: (e: { preventDefault: () => void }) => {
      e.preventDefault();
      return Promise.resolve();
    },
    querySelector: (s: string) =>
      new Map([
        ['[name="username"]', input],
        ['[name="password"]', secret],
        ["button", submit],
      ]).get(s),
  };
  const logout = { ...node("button"), onclick: async () => {} };
  const status = node("output"),
    view = {
      ...node("section"),
      replaceChildren: vi.fn(),
      querySelector: () => null,
    };
  const fragment = {
    querySelector: (s: string) => {
      if (s === "#folder-status") return node("p");
      if (s === "#folder-recovery") return node("div");
      return node(
        s.startsWith("#") ? (s.endsWith("status") ? "output" : "button") : s,
      );
    },
  };
  const template = {
    localName: "template",
    content: { cloneNode: () => fragment },
  };
  const map = new Map<string, unknown>([
    ["#session-login", form],
    ["#session-logout", logout],
    ["#session-status", status],
    ["#session-library", view],
    ["#library-controls", template],
  ]);
  const events = new EventTarget();
  const memory = new Map<string, string>();
  vi.stubGlobal("document", { querySelector: (s: string) => map.get(s) });
  vi.stubGlobal("window", events);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => memory.set(k, v),
    removeItem: (k: string) => memory.delete(k),
  });
  const grant = (device: string) =>
    memory.set(sessionKey, JSON.stringify({ csrf: "synthetic", device }));
  const change = (key: string) =>
    events.dispatchEvent(Object.assign(new Event("storage"), { key }));
  return { form, submit, logout, secret, status, map, change, memory, grant };
}
it("signs in and out, hides old account contents, and handles rejected credentials and CSRF", async () => {
  const ui = controls();
  const f = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", f);
  const db = await openStore("session-ui", () => {});
  const send = () => ui.form.onsubmit({ preventDefault: () => {} });
  try {
    f.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await mountSession(db);
    expect(ui.status.value).toBe(signedOut);
    f.mockResolvedValueOnce(new Response(null, { status: 401 }));
    ui.secret.value = "synthetic";
    await send();
    expect(ui.secret.value).toBe("");
    expect(ui.submit.disabled).toBe(false);
    f.mockResolvedValueOnce(
      Response.json({ device: identity.device, csrf: "local" }),
    ).mockResolvedValueOnce(Response.json(identity));
    await send();
    expect(ui.form.hidden).toBe(true);
    expect(ui.logout.hidden).toBe(false);
    expect(mount).toHaveBeenCalledWith(
      db,
      expect.anything(),
      expect.objectContaining({ identity, destination }),
    );
    f.mockResolvedValueOnce(
      new Response(null, { status: 403 }),
    ).mockResolvedValueOnce(Response.json(identity));
    await ui.logout.onclick();
    expect(ui.status.value).toContain("Sign-out failed");
    f.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(
      new Response(null, { status: 401 }),
    );
    await ui.logout.onclick();
    expect(ui.status.value).toBe(signedOut);
    await ui.logout.onclick();
    expect(ui.logout.hidden).toBe(true);
  } finally {
    db.close();
  }
});
it("opens a saved library offline without granting download controls", async () => {
  const ui = controls();
  const db = await openStore("session-offline-controls", () => {});
  const offline = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new TypeError("Offline"));
  vi.stubGlobal("fetch", offline);
  try {
    ui.memory.set(cacheKey, JSON.stringify(identity));
    ui.grant(identity.device);
    await mountSession(db);
    expect(mount).toHaveBeenLastCalledWith(db, expect.anything(), {
      local: identity.device.replace("device:", "library:"),
      identity: undefined,
      destination,
    });
  } finally {
    db.close();
  }
});
it("reacts to another tab, preserves the verified offline selection and suppresses stale replies", async () => {
  const ui = controls();
  const db = await openStore("session-tabs", () => {});
  const f = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", f);
  try {
    f.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await mountSession(db);
    expect(ui.status.value).toContain("unconfigured");
    ui.memory.set(cacheKey, JSON.stringify(identity));
    ui.grant("other");
    f.mockRejectedValueOnce(new TypeError("Offline"));
    ui.change(sessionKey);
    await vi.waitFor(() => {
      expect(ui.status.value).toBe("Service unavailable.");
    });
    ui.grant(identity.device);
    f.mockRejectedValueOnce(new TypeError("Offline"));
    ui.change(sessionKey);
    await vi.waitFor(() => {
      expect(ui.status.value).toContain("Offline saved account");
    });
    expect(ui.logout.disabled).toBe(true);
    const { pending, respond: answer } = deferredResponse();
    f.mockReturnValueOnce(pending);
    ui.change(sessionKey);
    f.mockResolvedValueOnce(new Response(null, { status: 401 }));
    ui.change(sessionKey);
    await vi.waitFor(() => {
      expect(ui.status.value).toBe(signedOut);
    });
    answer(Response.json(identity));
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(ui.status.value).toBe(signedOut);
    f.mockRejectedValueOnce(new TypeError("Offline"));
    ui.change(sessionKey);
    await vi.waitFor(() => {
      expect(ui.status.value).toBe("Service unavailable.");
    });
    f.mockResolvedValueOnce(new Response(null, { status: 503 }));
    ui.change(sessionKey);
    await vi.waitFor(() => {
      expect(ui.status.value).toContain("verify");
    });
    ui.change("other");
    ui.map.delete("#session-library");
    await expect(mountSession(db)).rejects.toThrow("Missing session control");
  } finally {
    db.close();
  }
});

it("does not expose a cached library while a rejected cookie check is pending", async () => {
  const ui = controls();
  const f = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", f);
  const db = await openStore("session-delayed-cookie", () => {});
  try {
    mount.mockClear();
    ui.memory.set(cacheKey, JSON.stringify(identity));
    ui.grant(identity.device);
    const { pending, respond } = deferredResponse();
    f.mockReturnValueOnce(pending);
    const mounting = mountSession(db);
    await Promise.resolve();
    expect(mount).not.toHaveBeenCalled();
    expect(ui.logout.hidden).toBe(true);
    respond(new Response(null, { status: 401 }));
    await mounting;
    expect(mount).not.toHaveBeenCalled();
    expect(ui.status.value).toBe(signedOut);
  } finally {
    db.close();
  }
});

it("can sign out before the authenticated library finishes mounting", async () => {
  const ui = controls();
  const db = await openStore("session-early-logout", () => {});
  const f = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", f);
  try {
    ui.grant(identity.device);
    let release = () => {};
    mount.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    f.mockResolvedValueOnce(Response.json(identity));
    const mounting = mountSession(db);
    await vi.waitFor(() => {
      expect(mount).toHaveBeenCalled();
    });
    expect(ui.logout.hidden).toBe(false);
    f.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(
      new Response(null, { status: 401 }),
    );
    await ui.logout.onclick();
    expect(f).toHaveBeenCalledWith(
      "/v1/logout",
      expect.objectContaining({ method: "POST" }),
    );
    expect(ui.status.value).toBe(signedOut);
    release();
    await mounting;
    expect(ui.status.value).toBe(signedOut);
  } finally {
    db.close();
  }
});

it("retires a stalled session recheck and ignores its late successful response", async () => {
  const ui = controls();
  const db = await openStore("session-recheck-deadline", () => {});
  const f = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", f);
  try {
    mount.mockClear();
    ui.grant(identity.device);
    f.mockResolvedValueOnce(Response.json(identity));
    await mountSession(db);
    const selection = mount.mock.lastCall?.[2] as {
      recheck: () => Promise<void>;
    };
    const { pending: response, respond: late } = deferredResponse();
    f.mockReturnValueOnce(response);
    vi.useFakeTimers();
    const pending = selection.recheck();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(ui.status.value).toContain("Checking");
    expect(ui.memory.get(cacheKey)).toBe("null");
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(f.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
    expect(ui.status.value).toContain("Session verification timed out");
    expect(ui.form.hidden).toBe(false);
    expect(ui.logout.hidden).toBe(true);
    late(Response.json(identity));
    await vi.advanceTimersByTimeAsync(1);
    expect(mount).toHaveBeenCalledOnce();
    expect(ui.memory.get(cacheKey)).toBe("null");
  } finally {
    vi.useRealTimers();
    db.close();
  }
});
