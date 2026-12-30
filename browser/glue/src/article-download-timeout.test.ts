import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadArticles } from "./article-download";
import { openStore } from "./storage";
import { initializeStore } from "./web";
import { readResources } from "./resources";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";

await initializeStore({ module_or_path: browserStoreBinary() });
const uuid = "550e8400-e29b-41d4-a716-446655440000";
const identity = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};
const binding = {
  local: identity.library,
  remote: {
    server: identity.server,
    account: identity.account,
    library: identity.library,
  },
  device: identity.device,
  epoch: identity.epoch,
  incarnation: identity.epoch,
  last_sequence: 0,
};
const fixture = new TextDecoder()
  .decode(readFixture("../fixtures/wire/valid.ndjson"))
  .split("\n")
  .find((line) => line.includes('"Changes"'));
if (!fixture) throw Error("Missing change fixture");
const {
  payload: {
    Changes: {
      changes: [record],
    },
  },
} = JSON.parse(fixture) as {
  payload: { Changes: { changes: [{ effect: { item: string } }] } };
};
const item = record.effect.item;
const text = "Verified downloaded text.";
const first = [
  {
    position: 1,
    action: "put",
    kind: "libraries",
    id: identity.library,
    generation: 1,
    body: { id: identity.library, name: "Library" },
  },
  {
    position: 2,
    action: "put",
    kind: "items",
    id: item,
    generation: 1,
    body: { id: item, title: "Article", text },
  },
];
const second = [{ position: 3, action: "typed", record }];
const timeout = 15_000;
const fetcher = vi.fn<typeof fetch>();
const request = { identity, binding, check: vi.fn<() => void>() };
let db: IDBDatabase;

beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
  fetcher.mockReset();
  request.check.mockReset();
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("localStorage", {
    getItem: () =>
      JSON.stringify({ device: identity.device, csrf: "synthetic" }),
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * Encode one independently selected service checkpoint page.
 * @param start - Page's starting verified resource position.
 * @returns Exact service frame containing the next prefix.
 */
function response(start: 0 | 2) {
  return Response.json({
    version: 2,
    destination: binding.remote,
    epoch: identity.epoch,
    stream: "stream",
    start,
    high_water: 3,
    events: start === 0 ? first : second,
    cursor: start === 0 ? "pending" : "complete",
  });
}

/**
 * Expose a deliberately late synthetic HTTP result.
 * @returns Manually releasable response promise.
 */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

/**
 * Obtain a fetch call's browser-level cancellation signal.
 * @param index - Request ordinal being tested.
 * @returns Signal used by that specific network step.
 */
function stepSignal(index: number) {
  const signal = fetcher.mock.calls[index]?.[1]?.signal;
  if (!signal) throw Error("Missing step signal");
  return signal;
}

/**
 * Pause the next fetch even if its cancellation signal is ignored.
 * @returns A promise announcing arrival and a late response capability.
 */
function stalledFetch() {
  const arrived = deferred<undefined>();
  const result = deferred<Response>();
  fetcher.mockImplementationOnce(() => {
    arrived.resolve(undefined);
    return result.promise;
  });
  return { arrived, result };
}

it("bounds a stalled session lookup and prevents its late reply from starting a poll", async () => {
  const stalled = stalledFetch();
  const stopped = expect(downloadArticles(db, request)).rejects.toThrow(
    "timed out",
  );
  await stalled.arrived.promise;
  const signal = stepSignal(0);
  await vi.advanceTimersByTimeAsync(timeout);
  await stopped;
  expect(signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  stalled.result.resolve(Response.json(identity));
  await vi.advanceTimersByTimeAsync(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await readResources(db, binding)).toMatchObject({
    generation: 0,
    position: 0,
  });
});

it("bounds session JSON consumption and ignores a completed late session stream", async () => {
  const started = deferred<ReadableStreamDefaultController<Uint8Array>>();
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      started.resolve(controller);
    },
  });
  fetcher.mockResolvedValueOnce(new Response(stream));
  const stopped = expect(downloadArticles(db, request)).rejects.toThrow(
    "timed out",
  );
  const controller = await started.promise;
  await vi.advanceTimersByTimeAsync(timeout);
  await stopped;
  expect(stepSignal(0).aborted).toBe(true);
  controller.enqueue(new TextEncoder().encode(JSON.stringify(identity)));
  controller.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each(["timeout", "abort"] as const)(
  "preserves a verified prefix after POST %s and retries its exact cursor",
  async (mode) => {
    const external = new AbortController();
    fetcher
      .mockResolvedValueOnce(Response.json(identity))
      .mockResolvedValueOnce(response(0));
    const stalled = stalledFetch();
    const stopped = expect(
      downloadArticles(db, { ...request, signal: external.signal }),
    ).rejects.toThrow(mode === "timeout" ? "timed out" : "retired");
    await stalled.arrived.promise;
    const original = fetcher.mock.calls[2]?.[1]?.body;
    expect(await readResources(db, binding)).toMatchObject({
      position: 2,
      cursor: "pending",
    });
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(timeout);
    else external.abort(Error("Reader retired"));
    await stopped;
    expect(stepSignal(2).aborted).toBe(true);
    fetcher
      .mockResolvedValueOnce(Response.json(identity))
      .mockResolvedValueOnce(response(2));
    expect(await downloadArticles(db, request)).toBe(true);
    expect(fetcher.mock.calls[4]?.[1]?.body).toEqual(original);
    const before = await readResources(db, binding, item);
    expect(before).toMatchObject({ position: 3, cursor: "complete", text });
    stalled.result.resolve(response(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(await readResources(db, binding, item)).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["timeout", "abort"] as const)(
  "returns on %s despite a blocked or failed frame stream cleanup",
  async (mode) => {
    const external = new AbortController();
    fetcher
      .mockResolvedValueOnce(Response.json(identity))
      .mockResolvedValueOnce(response(0));
    const arrived = deferred<undefined>();
    const canceled = vi.fn(() =>
      mode === "timeout"
        ? new Promise<void>(() => {})
        : Promise.reject(Error("Source cleanup failed")),
    );
    fetcher.mockImplementationOnce(async () => {
      const partial = new Uint8Array(await response(2).arrayBuffer());
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(partial);
            arrived.resolve(undefined);
            return new Promise<void>(() => {});
          },
          cancel: canceled,
        },
        { highWaterMark: 0 },
      );
      return new Response(stream);
    });
    const stopped = expect(
      downloadArticles(db, { ...request, signal: external.signal }),
    ).rejects.toThrow(mode === "timeout" ? "timed out" : "retired");
    await arrived.promise;
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(timeout);
    else external.abort(Error("Reader retired"));
    await stopped;
    expect(stepSignal(2).aborted).toBe(true);
    expect(canceled).toHaveBeenCalledOnce();
    expect(await readResources(db, binding)).toMatchObject({
      position: 2,
      cursor: "pending",
    });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("aborts an already stopped selection and promptly rejects an in-flight lookup", async () => {
  const external = new AbortController();
  external.abort();
  await expect(
    downloadArticles(db, { ...request, signal: external.signal }),
  ).rejects.toHaveProperty("name", "AbortError");
  expect(fetcher).not.toHaveBeenCalled();
  const active = new AbortController();
  const stalled = stalledFetch();
  const stopped = expect(
    downloadArticles(db, { ...request, signal: active.signal }),
  ).rejects.toHaveProperty("name", "AbortError");
  await stalled.arrived.promise;
  active.abort();
  await stopped;
  expect(stepSignal(0).aborted).toBe(true);
  stalled.result.resolve(Response.json(identity));
  await vi.advanceTimersByTimeAsync(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("rejects an oversized stream immediately without waiting for its source cleanup", async () => {
  const canceled = vi.fn(() => new Promise<void>(() => {}));
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(new Uint8Array(1_048_577));
    },
    cancel: canceled,
  });
  fetcher
    .mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(new Response(stream));
  await expect(downloadArticles(db, request)).rejects.toThrow(
    "exceeds the supported size",
  );
  expect(canceled).toHaveBeenCalledOnce();
  expect(await readResources(db, binding)).toMatchObject({
    generation: 0,
    position: 0,
  });
  expect(vi.getTimerCount()).toBe(0);
});

it("uses a separate deadline for each successful page rather than one action-wide timer", async () => {
  fetcher.mockResolvedValueOnce(Response.json(identity));
  const a = stalledFetch();
  const b = stalledFetch();
  const action = downloadArticles(db, request);
  await a.arrived.promise;
  await vi.advanceTimersByTimeAsync(timeout - 1);
  a.result.resolve(response(0));
  await b.arrived.promise;
  await vi.advanceTimersByTimeAsync(timeout - 1);
  b.result.resolve(response(2));
  expect(await action).toBe(true);
  expect(stepSignal(1).aborted).toBe(false);
  expect(stepSignal(2).aborted).toBe(false);
  expect(await readResources(db, binding, item)).toMatchObject({
    text,
    position: 3,
  });
  expect(vi.getTimerCount()).toBe(0);
});
