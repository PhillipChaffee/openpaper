import { afterEach, expect, it, vi } from "vitest";
import { summaryInWorker } from "./article-summary-client";

const sample = "🌙".repeat(500);
const unavailable = "Offline summary is unavailable";

/** Model the dedicated worker and its owning view without browser side effects.
 * @returns A client opening and the observables for its lifecycle.
 */
function setup() {
  const worker = {
    onmessage: vi.fn<(event: { data: unknown }) => void>(),
    onerror: () => {},
    onmessageerror: () => {},
    terminate: vi.fn(),
    postMessage: vi.fn<(text: string) => void>(),
  };
  const construct = vi.fn<
    (_url: URL, _options: WorkerOptions) => typeof worker
  >(function () {
    return worker;
  });
  vi.stubGlobal("Worker", construct);
  const disconnect = vi.fn();
  let changed = () => {};
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(callback: () => void) {
        changed = callback;
      }
      observe = vi.fn();
      disconnect = disconnect;
    },
  );
  const panel = { isConnected: true, ownerDocument: {} };
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  const current = vi.fn(() => true);
  const run = (text = sample) =>
    summaryInWorker(
      text,
      panel as unknown as HTMLElement,
      controller.signal,
      current,
    );
  const reply = (result: unknown) => {
    worker.onmessage({ data: { ok: true, result } });
  };
  const detach = () => {
    panel.isConnected = false;
    changed();
  };
  return {
    worker,
    construct,
    controller,
    panel,
    current,
    run,
    reply,
    detach,
    disconnect,
    remove,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("uses a fresh module worker, sends only verified text and preserves ranked half-open scalar pairs", async () => {
  const { worker, construct, run, reply, disconnect, remove } = setup();
  const pending = run();
  expect(construct).toHaveBeenCalledWith(expect.any(URL), { type: "module" });
  expect(String(construct.mock.calls[0]?.[0])).toContain(
    "article-summary-worker.js",
  );
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith(sample);
  const result = new Uint32Array([480, 500, 0, 480]);
  reply(result);
  await expect(pending).resolves.toEqual(result);
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
});

it("preserves successful empty results, including empty source text, and permits four nonoverlapping pairs", async () => {
  const empty = setup();
  const pending = empty.run("");
  empty.reply(new Uint32Array());
  await expect(pending).resolves.toEqual(new Uint32Array());
  const full = setup();
  const waiting = full.run("abcd");
  const result = new Uint32Array([3, 4, 0, 1, 2, 3, 1, 2]);
  full.reply(result);
  await expect(waiting).resolves.toEqual(result);
});

it("accepts an empty typed reply without counting scalars in the maximum-size source", async () => {
  const { run, reply } = setup();
  const text = "!?".repeat(131072);
  const pending = run(text);
  const iterator = vi.spyOn(String.prototype, Symbol.iterator);
  reply(new Uint32Array());
  const result = await pending;
  const scannedSource = iterator.mock.contexts.some(
    (context) => context === text,
  );
  iterator.mockRestore();
  expect(result).toEqual(new Uint32Array());
  expect(scannedSource).toBe(false);
});

it.each([
  undefined,
  null,
  [],
  [0, 1],
  new Int32Array(),
  new Int32Array([0, 1]),
  new Uint32Array([0]),
  new Uint32Array([0, 1, 1, 2, 2, 3, 3, 4, 4, 5]),
  new Uint32Array([0, 0]),
  new Uint32Array([2, 1]),
  new Uint32Array([499, 501]),
  new Uint32Array([0, 481]),
  new Uint32Array([2, 5, 1, 3]),
  new Uint32Array([2, 5, 2, 5]),
])(
  "rejects malformed, oversized, out-of-bounds or overlapping ranges (%s)",
  async (result) => {
    const { run, reply, worker } = setup();
    const pending = run();
    reply(result);
    await expect(pending).rejects.toThrow(unavailable);
    expect(worker.terminate).toHaveBeenCalledOnce();
  },
);

it.each([
  String.fromCharCode(0xd800),
  String.fromCharCode(0xdc00),
  "x".repeat(262145),
  "🌙".repeat(65537),
  42 as unknown as string,
])(
  "rejects invalid or oversized input before creating a worker",
  async (text) => {
    const { run, construct } = setup();
    await expect(run(text)).rejects.toThrow(unavailable);
    expect(construct).not.toHaveBeenCalled();
  },
);

it("rejects obsolete openings before launching even when ownership checking fails", async () => {
  const aborted = setup();
  aborted.controller.abort();
  await expect(aborted.run()).rejects.toThrow(unavailable);
  expect(aborted.construct).not.toHaveBeenCalled();
  const detached = setup();
  detached.panel.isConnected = false;
  await expect(detached.run()).rejects.toThrow(unavailable);
  expect(detached.construct).not.toHaveBeenCalled();
  const retired = setup();
  retired.current.mockReturnValue(false);
  await expect(retired.run()).rejects.toThrow(unavailable);
  expect(retired.construct).not.toHaveBeenCalled();
  const failed = setup();
  failed.current.mockImplementationOnce(() => {
    throw Error(sample);
  });
  await expect(failed.run()).rejects.toThrow(unavailable);
  expect(failed.construct).not.toHaveBeenCalled();
});

it("cancels on abort and detachment and rejects stale replies before observer delivery", async () => {
  const aborted = setup();
  const first = aborted.run();
  aborted.controller.abort();
  aborted.reply(new Uint32Array());
  await expect(first).rejects.toThrow(unavailable);
  expect(aborted.worker.terminate).toHaveBeenCalledOnce();
  const detached = setup();
  const second = detached.run();
  detached.detach();
  await expect(second).rejects.toThrow(unavailable);
  expect(detached.worker.terminate).toHaveBeenCalledOnce();
  const retired = setup();
  const third = retired.run();
  retired.current.mockReturnValue(false);
  retired.reply(new Uint32Array());
  await expect(third).rejects.toThrow(unavailable);
  expect(retired.worker.terminate).toHaveBeenCalledOnce();
  const late = setup();
  const fourth = late.run();
  late.reply(new Uint32Array());
  late.controller.abort();
  await expect(fourth).rejects.toThrow(unavailable);
  expect(late.worker.terminate).toHaveBeenCalledOnce();
});

it("sanitizes construction, worker and message failures", async () => {
  const unopened = setup();
  unopened.construct.mockImplementationOnce(() => {
    throw Error(sample);
  });
  await expect(unopened.run()).rejects.toThrow(unavailable);
  const failed = setup();
  const waiting = failed.run();
  failed.worker.onerror();
  await expect(waiting).rejects.toThrow(unavailable);
  expect(failed.worker.terminate).toHaveBeenCalledOnce();
  const corrupt = setup();
  const receiving = corrupt.run();
  corrupt.worker.onmessageerror();
  await expect(receiving).rejects.toThrow(unavailable);
  expect(corrupt.worker.terminate).toHaveBeenCalledOnce();
  const missing = setup();
  const noResult = missing.run();
  missing.worker.onmessage({ data: { ok: true } });
  await expect(noResult).rejects.toThrow(unavailable);
  const rejected = setup();
  const issuing = rejected.run();
  rejected.worker.onmessage({ data: { ok: false, error: sample } });
  await expect(issuing).rejects.toThrow(unavailable);
});
