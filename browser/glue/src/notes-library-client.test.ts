import { afterEach, expect, it, vi } from "vitest";
import {
  searchNotesInWorker,
  type NotesReply,
  type NotesRequest,
  type NotePage,
  type NoteRow,
} from "./notes-library-client";
import type { Binding } from "./confirmed";

const request: NotesRequest = {
  database: "reader",
  binding: { local: "selected" } as Binding,
  query: "private",
  offset: 24,
};
const row: NoteRow = {
  ref: { item: "id", generation: 1, digest: "digest" },
  title: "Title",
  highlight: {
    id: "annotation",
    revision: 1,
    start: 0,
    end: 1,
    quote: "😀",
    note: "private",
  },
};
const result: NotePage = { rows: [row], more: true, partial: true };

/** Observe the request boundary and simulate browser lifecycle events.
 * @returns Controls for the actual client and the worker's terminal events.
 */
function setup() {
  const worker = {
    onmessage: vi.fn<(event: { data: NotesReply }) => void>(),
    onerror: () => {},
    onmessageerror: () => {},
    terminate: vi.fn(),
    postMessage: vi.fn<(request: NotesRequest) => void>(),
  };
  const construct = vi.fn<
    (_url: URL, _options: WorkerOptions) => typeof worker
  >(function () {
    return worker;
  });
  vi.stubGlobal("Worker", construct);
  let changed = () => {};
  const disconnect = vi.fn();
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
  const run = () =>
    searchNotesInWorker(
      request,
      panel as unknown as HTMLElement,
      controller.signal,
      current,
    );
  const detach = () => {
    panel.isConnected = false;
    changed();
  };
  const retire = () => {
    current.mockReturnValue(false);
  };
  return {
    worker,
    construct,
    disconnect,
    remove,
    controller,
    current,
    run,
    panel,
    detach,
    retire,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("sends exactly the search scope and returns a typed page after releasing all ownership", async () => {
  const { worker, construct, disconnect, remove, run } = setup();
  const pending = run();
  expect(construct).toHaveBeenCalledWith(expect.any(URL), { type: "module" });
  expect(String(construct.mock.calls[0]?.[0])).toContain(
    "notes-library-worker.js",
  );
  expect(worker.postMessage).toHaveBeenCalledWith(request);
  worker.onmessage({ data: { ok: true, result } });
  await expect(pending).resolves.toEqual(result);
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
});

it("rejects a retired or detached scope synchronously even when observer delivery has not occurred", async () => {
  const retired = setup();
  const waiting = retired.run();
  retired.retire();
  retired.worker.onmessage({ data: { ok: true, result } });
  await expect(waiting).rejects.toThrow("canceled");
  expect(retired.worker.terminate).toHaveBeenCalledOnce();
  const detached = setup();
  const stale = detached.run();
  detached.panel.isConnected = false;
  detached.worker.onmessage({ data: { ok: true, result: undefined } });
  await expect(stale).rejects.toThrow("canceled");
  expect(detached.worker.terminate).toHaveBeenCalledOnce();
});

it("cancels on abort, detachment or a retired scope before posting", async () => {
  const aborted = setup();
  const first = aborted.run();
  aborted.controller.abort();
  await expect(first).rejects.toThrow("canceled");
  aborted.worker.onmessage({ data: { ok: true, result } });
  expect(aborted.worker.terminate).toHaveBeenCalledOnce();
  const detached = setup();
  const second = detached.run();
  detached.detach();
  await expect(second).rejects.toThrow("canceled");
  const retired = setup();
  retired.retire();
  await expect(retired.run()).rejects.toThrow("canceled");
  expect(retired.worker.postMessage).not.toHaveBeenCalled();
});

it("handles invalid queries and safe worker or message failures", async () => {
  const invalid = setup();
  const pending = invalid.run();
  invalid.worker.onmessage({ data: { ok: true, result: undefined } });
  await expect(pending).resolves.toBeUndefined();
  expect(invalid.disconnect).toHaveBeenCalledOnce();
  const rejected = setup();
  const reply = rejected.run();
  rejected.worker.onmessage({ data: { ok: false } });
  await expect(reply).rejects.toThrow("unavailable");
  for (const failure of ["onerror", "onmessageerror"] as const) {
    const failed = setup();
    const awaiting = failed.run();
    failed.worker[failure]();
    await expect(awaiting).rejects.toThrow("unavailable");
    expect(failed.worker.terminate).toHaveBeenCalledOnce();
  }
  const badClone = setup();
  badClone.worker.postMessage.mockImplementationOnce(() => {
    throw Error("private");
  });
  await expect(badClone.run()).rejects.toThrow("Offline search is unavailable");
  expect(badClone.disconnect).toHaveBeenCalledOnce();
});

it("safely rejects failed worker construction, observer setup and malformed replies", async () => {
  const unavailable = "Offline search is unavailable";
  const unopened = setup();
  unopened.construct.mockImplementationOnce(() => {
    throw Error("private");
  });
  await expect(unopened.run()).rejects.toThrow(unavailable);
  const unobserved = setup();
  vi.stubGlobal("MutationObserver", function () {
    throw Error("private");
  });
  await expect(unobserved.run()).rejects.toThrow(unavailable);
  expect(unobserved.worker.terminate).toHaveBeenCalledOnce();
  const malformed = setup();
  const pending = malformed.run();
  malformed.worker.onmessage({ data: { ok: true } as NotesReply });
  await expect(pending).rejects.toThrow(unavailable);
  expect(malformed.disconnect).toHaveBeenCalledOnce();
});

it("rejects an exception from the current scope check without exposing its contents", async () => {
  const { worker, current, run } = setup();
  const pending = run();
  current.mockImplementationOnce(() => {
    throw Error("private");
  });
  worker.onmessage({ data: { ok: true, result } });
  await expect(pending).rejects.toThrow("Search canceled");
  expect(worker.terminate).toHaveBeenCalledOnce();
});
