import "fake-indexeddb/auto";
import { beforeEach, expect, it, vi } from "vitest";
import { openStore, commitRows } from "./storage";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  cacheKey,
  csrfFor,
  currentSession,
  knownService,
  registerAccount,
  readerSession,
  sessionKey,
  sessionReplica,
  signIn,
} from "./session";
await initializeStore({ module_or_path: browserStoreBinary() });
const u = "11111111-1111-4111-8111-111111111111";
const identity = {
  server: "server:" + u,
  account: "account:" + u,
  library: "library:" + u,
  device: "device:" + u,
  epoch: "incarnation:" + u,
};
const fetcher = vi.fn<typeof fetch>();
beforeEach(() => {
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => m.get(key) ?? null,
    setItem: (key: string, value: string) => m.set(key, value),
  });
  vi.stubGlobal("fetch", fetcher.mockReset());
});
it.each([sessionKey, cacheKey])(
  "preserves a concurrent %s replacement when a cache write fails",
  async (key) => {
    const values = new Map([
      [sessionKey, "initial grant"],
      [cacheKey, "previous cache"],
    ]);
    const removeItem = vi.fn((name: string) => values.delete(name));
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: () => {
        values.set(key, "replacement");
        throw Error("Quota exceeded");
      },
      removeItem,
    });
    fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(readerSession().resolve(() => true, false)).rejects.toThrow(
      "storage is unavailable",
    );
    expect(values.get(key)).toBe("replacement");
    expect(removeItem).not.toHaveBeenCalled();
  },
);
it("sends one same-origin registration and accepts only a valid recovery response without storing it", async () => {
  const recovery = "A".repeat(43);
  const password = "synthetic passphrase";
  fetcher.mockResolvedValueOnce(Response.json({ recovery_code: recovery }));
  const controller = new AbortController();
  expect(await registerAccount("user", password, controller.signal)).toBe(
    recovery,
  );
  expect(fetcher).toHaveBeenCalledExactlyOnceWith("/v1/register", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "user",
      password,
    }),
    signal: controller.signal,
  });
  expect(knownService()).toBe(false);
  for (const response of [
    new Response(null, { status: 403 }),
    Response.json({ recovery_code: recovery }, { status: 201 }),
    Response.json(null),
    Response.json({ recovery_code: "invalid" }),
    new Response("invalid JSON"),
  ]) {
    fetcher.mockResolvedValueOnce(response);
    await expect(
      registerAccount("user", password, controller.signal),
    ).rejects.toThrow();
  }
  expect(knownService()).toBe(false);
});
it("validates the cookie identity and distinguishes unavailable services from signed-out sessions", async () => {
  for (const [code, expected] of [
    [401, null],
    [404, undefined],
  ] as const) {
    fetcher.mockResolvedValueOnce(new Response(null, { status: code }));
    expect(await currentSession()).toBe(expected);
  }
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(currentSession()).rejects.toThrow("verify");
  fetcher.mockResolvedValueOnce(Response.json({ ...identity, account: "bad" }));
  await expect(currentSession()).rejects.toThrow("Invalid session");
  fetcher.mockResolvedValueOnce(Response.json(identity));
  expect(await currentSession()).toEqual(identity);
});
it.each([
  [401, null],
  [404, undefined],
] as const)(
  "releases the unused session response body for status %s",
  async (status, expected) => {
    const cancel = vi.fn();
    fetcher.mockResolvedValueOnce(
      new Response(new ReadableStream({ cancel }), { status }),
    );
    expect(await currentSession()).toBe(expected);
    expect(cancel).toHaveBeenCalledOnce();
  },
);
it("releases a failed session response without exposing its contents", async () => {
  const cancel = vi.fn(() => Promise.reject(Error("Cannot release response")));
  fetcher.mockResolvedValueOnce(
    new Response(new ReadableStream({ cancel }), { status: 503 }),
  );
  await expect(currentSession()).rejects.toThrow(
    "Could not verify the server session.",
  );
  expect(cancel).toHaveBeenCalledOnce();
});
it("keeps the cookie in the browser and binds logout CSRF to its device", async () => {
  const { signOut } = readerSession();
  expect(knownService()).toBe(false);
  fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(signIn("user", "test")).rejects.toThrow("failed");
  for (const grant of [{ csrf: 2 }, { csrf: "" }, { csrf: "c" }]) {
    fetcher.mockResolvedValueOnce(Response.json(grant));
    await expect(signIn("user", "test")).rejects.toThrow("Invalid login");
  }
  await expect(signOut(identity)).rejects.toThrow("Sign in again");
  fetcher.mockResolvedValueOnce(
    Response.json({ csrf: "synthetic", device: identity.device }),
  );
  await signIn("user", "test");
  expect(knownService()).toBe(true);
  expect(csrfFor({ ...identity, device: "different" })).toBeUndefined();
  expect(fetcher).toHaveBeenLastCalledWith(
    "/v1/login",
    expect.objectContaining({
      redirect: "error",
      credentials: "same-origin",
      body: '{"username":"user","password":"test"}',
    }),
  );
  fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(signOut(identity)).rejects.toThrow("failed");
  fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await signOut(identity);
  expect(fetcher).toHaveBeenLastCalledWith(
    "/v1/logout",
    expect.objectContaining({ headers: { "X-CSRF-Token": "synthetic" } }),
  );
  expect(localStorage.getItem(sessionKey)).toBe("null");
  localStorage.setItem(cacheKey, "null");
  expect(knownService()).toBe(true);
});
it("opens the same login device in concurrent tabs and refuses foreign durable bindings", async () => {
  const db = await openStore("session-replicas", () => {});
  try {
    const local = identity.device.replace("device:", "library:");
    expect(
      await Promise.all([
        sessionReplica(db, identity),
        sessionReplica(db, identity),
      ]),
    ).toEqual([local, local]);
    expect(await sessionReplica(db, identity)).toBe(local);
    const different = "22222222-2222-4222-8222-222222222222";
    for (const field of ["server", "account", "library", "epoch"] as const) {
      await expect(
        sessionReplica(db, {
          ...identity,
          [field]: identity[field].replace(u, different),
        }),
      ).rejects.toThrow("conflict");
    }
    await commitRows(db, ["library", local], {
      expected: 1,
      rows: [["binding", "{"]],
    });
    await expect(sessionReplica(db, identity)).rejects.toThrow("conflict");
  } finally {
    db.close();
  }
});
