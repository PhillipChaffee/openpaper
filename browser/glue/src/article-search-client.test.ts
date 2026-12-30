import { afterEach, expect, it, vi } from "vitest";
import {
  searchInWorker,
  type SearchReply,
  type SearchRequest,
} from "./article-search-client";
import type { Binding } from "./confirmed";

const request = {
  database: "reader",
  binding: { local: "library" } as Binding,
  query: "words",
};

/**
 * Observe the worker and detach notification without invoking a browser.
 * @returns Controls for delivering the terminal event and revoking ownership.
 */
function setup() {
  const worker = {
    onmessage: vi.fn<(event: { data: SearchReply }) => void>(),
    onerror: () => {},
    onmessageerror: () => {},
    terminate: vi.fn(),
    postMessage: vi.fn<(request: SearchRequest) => void>(),
  };
  const terminate = worker.terminate;
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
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
  const run = () =>
    searchInWorker(request, panel as unknown as HTMLElement, controller.signal);
  const detach = () => {
    panel.isConnected = false;
    changed();
  };
  return { worker, terminate, disconnect, controller, run, detach };
}

afterEach(() => vi.unstubAllGlobals());

it("sends only scope and query, then releases the worker and observer", async () => {
  const { worker, terminate, disconnect, run } = setup();
  const pending = run();
  expect(worker.postMessage).toHaveBeenCalledWith(request);
  const result = {
    matches: ["item"],
    folders: [],
    summaries: [
      {
        id: "item",
        title: null,
        url: null,
        lifecycle: "Archived" as const,
        generation: 1,
        folder: null,
        wordCount: 1,
      },
    ],
  };
  worker.onmessage({ data: { ok: true, result } });
  await expect(pending).resolves.toEqual(result);
  expect(terminate).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
});

it("terminates the previous worker on superseding or detaching the view", async () => {
  const first = setup();
  const old = first.run();
  first.controller.abort();
  await expect(old).rejects.toThrow("canceled");
  expect(first.terminate).toHaveBeenCalledOnce();
  const second = setup();
  const stale = second.run();
  second.detach();
  await expect(stale).rejects.toThrow("canceled");
  expect(second.terminate).toHaveBeenCalledOnce();
  const third = setup();
  third.controller.abort();
  await expect(third.run()).rejects.toThrow("canceled");
  expect(third.worker.postMessage).not.toHaveBeenCalled();
});

it("cleans up after worker errors and invalid queries", async () => {
  const first = setup();
  const invalid = first.run();
  first.worker.onmessage({ data: { ok: true, result: undefined } });
  await expect(invalid).resolves.toBeUndefined();
  for (const fail of ["onerror", "onmessageerror", "reply"] as const) {
    const { worker, terminate, run } = setup();
    const pending = run();
    if (fail === "reply") worker.onmessage({ data: { ok: false } });
    else worker[fail]();
    await expect(pending).rejects.toThrow("unavailable");
    expect(terminate).toHaveBeenCalledOnce();
  }
  const { worker, terminate, run } = setup();
  worker.postMessage.mockImplementationOnce(() => {
    throw Error("clone failed");
  });
  await expect(run()).rejects.toThrow("unavailable");
  expect(terminate).toHaveBeenCalledOnce();
});
