import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  ambiguousCapabilities,
  assignment,
  binding,
  capability,
  entry,
  identity,
  page,
  receipt,
  remote,
} from "./favorites-transport-fixture";
import { favoritesTransport } from "./favorites-transport";
import { SessionRejected } from "./session";
import { initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });
const f = vi.fn<typeof fetch>();
let live: typeof identity;
let grant: string;
let capabilities: Response;
let reply: Response;

beforeEach(() => {
  live = structuredClone(identity);
  grant = "grant";
  capabilities = Response.json(capability);
  reply = Response.json(page);
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: identity.device, csrf: grant }),
  });
  vi.stubGlobal("fetch", f);
  f.mockImplementation((path) => {
    if (path === "/v1/session") return Promise.resolve(Response.json(live));
    if (path === "/v1/capabilities")
      return Promise.resolve(capabilities.clone());
    return Promise.resolve(reply);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  f.mockReset();
});

/** Select an isolated live browser replica for one test.
 * @returns A fresh mutable caller selection and guard.
 */
function selection() {
  return {
    binding: structuredClone(binding),
    identity: structuredClone(identity),
    check: vi.fn(),
  };
}

/** Collect endpoint calls that publish preference selectors.
 * @returns Exact outbound preference requests.
 */
function posts() {
  return f.mock.calls.filter(([, init]) => init?.method === "POST");
}

it("negotiates support before sending Wasm-validated preferences to the fixed routes", async () => {
  const transport = await favoritesTransport(selection());
  expect(f.mock.calls.map(([path]) => path).slice(0, 2)).toEqual([
    "/v1/session",
    "/v1/capabilities",
  ]);
  expect(posts()).toEqual([]);
  expect(f.mock.calls[1]?.[1]).toMatchObject({
    method: "GET",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
  });
  expect(await transport?.changes(0)).toEqual({
    after: 0,
    entries: [entry],
    more: false,
  });
  reply = Response.json(receipt);
  expect(await transport?.set(assignment)).toEqual(entry);
  expect(
    posts().map(([path, init]) => {
      expect(init).toMatchObject({
        redirect: "error",
        cache: "no-store",
        credentials: "same-origin",
        headers: { "X-CSRF-Token": "grant" },
      });
      expect(init?.headers).not.toHaveProperty("Openpaper-Replica");
      return [
        path,
        JSON.parse(
          new TextDecoder().decode(init?.body as Uint8Array),
        ) as unknown,
      ];
    }),
  ).toEqual([
    [
      "/v2/favorites/changes",
      { destination: remote, epoch: identity.epoch, after: 0 },
    ],
    [
      "/v2/favorites/set",
      { destination: remote, epoch: identity.epoch, ...assignment },
    ],
  ]);
});

it("only returns unsupported for a missing route or matching valid feature list", async () => {
  capabilities = new Response(null, { status: 404 });
  expect(await favoritesTransport(selection())).toBeUndefined();
  capabilities = Response.json({ ...capability, features: ["favorites_v10"] });
  expect(await favoritesTransport(selection())).toBeUndefined();
  for (const cap of [
    Response.json({ ...capability, library: "other" }),
    Response.json({ ...capability, server: "other" }),
    Response.json({ ...capability, epoch: "other" }),
    Response.json({ ...capability, version: "v2" }),
    Response.json({ ...capability, features: [false] }),
    Response.json({ ...capability, features: "favorites_v1" }),
    new Response("{"),
    ...ambiguousCapabilities.map((raw) => new Response(raw)),
    Response.json(null),
    new Response(new Uint8Array([0xff])),
    new Response(new Uint8Array(32769)),
    new Response(null, { status: 503 }),
  ]) {
    capabilities = cap;
    await expect(favoritesTransport(selection())).rejects.toBeDefined();
  }
  expect(posts()).toEqual([]);
});

it("rejects invalid scoped replies and enforces both frame bounds with the original bytes", async () => {
  const transport = await favoritesTransport(selection());
  for (const invalid of [
    Response.json({ ...page, destination: { ...remote, account: "other" } }),
    Response.json({ ...page, destination: { ...remote, library: "other" } }),
    Response.json({ ...page, after: 1 }),
    Response.json({ ...page, entries: [{ ...entry, revision: 0 }] }),
    new Response(new Uint8Array([0xff])),
    new Response(JSON.stringify(page).padEnd(32769, " ")),
    new Response(null, { status: 503 }),
  ]) {
    reply = invalid;
    await expect(transport?.changes(0)).rejects.toBeDefined();
  }
  reply = new Response(JSON.stringify(page).padEnd(32768, " "));
  expect(await transport?.changes(0)).toMatchObject({ after: 0 });
  for (const invalid of [
    new Response(JSON.stringify(receipt).padEnd(4097, " ")),
    new Response(
      JSON.stringify(receipt).replace(
        '"revision":1',
        '"revision":1,"revision":1',
      ),
    ),
    Response.json({ result: "recovery_required" }),
    new Response(null, { status: 409 }),
  ]) {
    reply = invalid;
    await expect(transport?.set(assignment)).rejects.toBeDefined();
  }
  reply = new Response(JSON.stringify(receipt).padEnd(4096, " "));
  expect(await transport?.set(assignment)).toEqual(entry);
  await expect(
    transport?.set({ ...assignment, generation: 0 }),
  ).rejects.toBeDefined();
});

it("rejects device replacement, changed selection, a changed grant and local cancellation", async () => {
  live = { ...identity, device: "device:550e8400-e29b-41d4-a716-446655440001" };
  await expect(favoritesTransport(selection())).rejects.toBeInstanceOf(
    SessionRejected,
  );
  live = identity;
  const selected = selection();
  const transport = await favoritesTransport(selected);
  selected.identity.account = "other";
  await expect(transport?.changes(0)).rejects.toThrow("selection changed");
  const active = await favoritesTransport(selection());
  grant = "replacement";
  await expect(active?.set(assignment)).rejects.toThrow("Session changed");
  const controller = new AbortController();
  const canceled = await favoritesTransport({
    ...selection(),
    signal: controller.signal,
  });
  controller.abort(Error("Stopped"));
  await expect(canceled?.changes(0)).rejects.toThrow("Stopped");
  expect(posts()).toEqual([]);
});

it("fails offline, on explicit session rejection and when the cookie changes between operations", async () => {
  f.mockRejectedValueOnce(Error("Offline"));
  await expect(favoritesTransport(selection())).rejects.toThrow("Offline");
  const transport = await favoritesTransport(selection());
  reply = new Response(null, { status: 401 });
  await expect(transport?.set(assignment)).rejects.toBeInstanceOf(
    SessionRejected,
  );
  live = { ...identity, device: "device:550e8400-e29b-41d4-a716-446655440001" };
  await expect(transport?.changes(0)).rejects.toBeInstanceOf(SessionRejected);
  expect(posts()).toHaveLength(1);
});

it("pins assignment bytes before awaiting the next cookie verification", async () => {
  const transport = await favoritesTransport(selection());
  const chosen = { ...assignment };
  reply = Response.json(receipt);
  const pending = transport?.set(chosen);
  chosen.favorite = false;
  expect(await pending).toEqual(entry);
  expect(posts()).toHaveLength(1);
  expect(
    JSON.parse(new TextDecoder().decode(posts()[0]?.[1]?.body as Uint8Array)),
  ).toMatchObject(assignment);
});

it("checks the grant chosen before the first asynchronous session lookup", async () => {
  f.mockImplementationOnce(() => {
    grant = "changed during verification";
    return Promise.resolve(Response.json(identity));
  });
  await expect(favoritesTransport(selection())).rejects.toThrow(
    "Session changed",
  );
  expect(f).toHaveBeenCalledTimes(1);
});

it("fences the reply against cookie replacement and mutations to the caller's binding", async () => {
  const selected = selection();
  const transport = await favoritesTransport(selected);
  f.mockImplementationOnce(() => {
    selected.binding.device = "other";
    return Promise.resolve(Response.json(identity));
  });
  await expect(transport?.changes(0)).rejects.toThrow("selection changed");
  expect(posts()).toEqual([]);
  const fresh = await favoritesTransport(selection());
  f.mockResolvedValueOnce(Response.json(identity)).mockImplementationOnce(
    () => {
      live = {
        ...identity,
        account: "account:550e8400-e29b-41d4-a716-446655440001",
      };
      return Promise.resolve(Response.json(receipt));
    },
  );
  await expect(fresh?.set(assignment)).rejects.toBeInstanceOf(SessionRejected);
});

it("surfaces capability session rejection and refuses an aborted selection before network work", async () => {
  capabilities = new Response(null, { status: 401 });
  await expect(favoritesTransport(selection())).rejects.toBeInstanceOf(
    SessionRejected,
  );
  f.mockClear();
  const controller = new AbortController();
  controller.abort(Error("Retired"));
  await expect(
    favoritesTransport({ ...selection(), signal: controller.signal }),
  ).rejects.toThrow("Retired");
  expect(f).not.toHaveBeenCalled();
});

it.each(["capabilities", "changes"] as const)(
  "bounds a stalled %s stream and cancels its reader",
  async (route) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const controller = new AbortController();
      const selected = { ...selection(), signal: controller.signal };
      const transport =
        route === "changes" ? await favoritesTransport(selected) : undefined;
      const cancel = vi.fn();
      let arrived = () => {};
      const started = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(source) {
            source.enqueue(new TextEncoder().encode("{"));
            arrived();
            return new Promise<void>(() => {});
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      f.mockResolvedValueOnce(Response.json(identity)).mockResolvedValueOnce(
        new Response(stream),
      );
      const stopped = expect(
        route === "changes"
          ? transport?.changes(0)
          : favoritesTransport(selected),
      ).rejects.toThrow("timed out");
      await started;
      await vi.advanceTimersByTimeAsync(15_000);
      await stopped;
      expect(cancel).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);
