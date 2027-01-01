import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { inspectReader, readerFolderPage } from "./extension-reader-link";
import { mountReceiver, retireReceiver } from "./reader-receiver";
import type { readerFolderSource } from "./reader-folder-source";
import {
  folderRequestEvent,
  folderReplyPrefix,
  folderTimeout,
  foldersUnavailable,
} from "./linked-folder-protocol";
import { binding } from "./resource-page-fixture";

const { runInNewContext } = await vi.importActual<{
  runInNewContext: (
    source: string,
    globals: Record<string, unknown>,
  ) => unknown;
}>("node:vm");

type Injection = {
  target: { tabId: number; documentIds?: string[] };
  func: () => unknown;
  args?: unknown[];
};
const { execute, query } = vi.hoisted(() => ({
  execute:
    vi.fn<
      (call: Injection) => Promise<{ result: unknown; documentId?: string }[]>
    >(),
  query: vi.fn(() => Promise.resolve([{ id: 9 }])),
}));
vi.mock("./client", () => ({
  api: { scripting: { executeScript: execute }, tabs: { query } },
}));
await initializeStore({ module_or_path: browserStoreBinary() });
const doc = "selected-document";
const origin = "https://reader.example.test";
const identity = {
  ...binding.remote,
  device: binding.device,
  epoch: binding.epoch,
};
const choice = {
  id: "folder:11111111-1111-4111-8111-111111111111",
  title: "研究 · Folder 1",
};
const page = { choices: [choice], more: false };
const empty = { choices: [], more: false };
const serialized = (call: Injection) => {
  const source = "(" + call.func.toString() + ")";
  const isolated = runInNewContext(source, {
    window,
    location,
    document,
    crypto,
    Date,
    CustomEvent,
    setTimeout,
    clearTimeout,
  }) as (...args: unknown[]) => unknown;
  return isolated(...(call.args ?? []));
};
beforeEach(() => {
  vi.clearAllMocks();
  execute.mockImplementation(async (call) => [
    { result: await serialized(call), documentId: doc },
  ]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Mount a registered reader and execute each injected function in a fresh isolated global.
 * @returns The synthetic reader's opt-in, observable folder source and panel.
 */
function reader() {
  const host = Object.assign(new EventTarget(), { isSecureContext: true });
  vi.stubGlobal("window", Object.assign(host, { top: host }));
  vi.stubGlobal("location", { origin, protocol: "moz-extension:" });
  const button = { onclick: () => {}, setAttribute: vi.fn() };
  const status = { textContent: "" };
  const dataset: Record<string, string> = {};
  const panel = Object.assign(new EventTarget(), {
    dataset,
    isConnected: true,
    querySelector: (selector: string) =>
      selector === "button" ? button : status,
  });
  vi.stubGlobal("document", { getElementById: () => panel });
  const folders = vi
    .fn<ReturnType<typeof readerFolderSource>>()
    .mockResolvedValue(page);
  const current = vi.fn(() => true);
  const download = { click: vi.fn() };
  const root = panel as unknown as HTMLElement;
  mountReceiver(root, {
    identity,
    folders,
    current,
    recheck: vi.fn(),
    download: download as unknown as HTMLButtonElement,
  });
  return { button, panel, root, folders, current, download };
}

it("requires a deliberate request and exchanges only string tickets, offsets and one bounded page", async () => {
  const ui = reader();
  const events: unknown[] = [];
  ui.panel.addEventListener(folderRequestEvent, (event) =>
    events.push((event as CustomEvent<unknown>).detail),
  );
  ui.button.onclick();
  const link = await inspectReader();
  expect(ui.folders).not.toHaveBeenCalled();
  expect(events).toEqual([]);
  expect(await readerFolderPage(link, 0)).toEqual(page);
  expect(events).toHaveLength(1);
  expect(JSON.parse(String(events[0]))).toEqual({
    nonce: link.nonce,
    offset: 0,
    ticket: expect.any(String) as unknown,
  });
  expect(ui.folders).toHaveBeenCalledExactlyOnceWith(0, expect.any(Function));
  expect(execute.mock.calls.slice(1).map(([call]) => call.target)).toEqual(
    Array.from({ length: 3 }, () => ({ tabId: 9, documentIds: [doc] })),
  );
  expect(ui.download.click).not.toHaveBeenCalled();
  expect(query).toHaveBeenCalledTimes(1);
  expect(ui.panel.dataset["openpaperReceiver"]).toBe(link.marker);
  ui.folders.mockResolvedValue(empty);
  expect(await readerFolderPage(link, 16)).toEqual(empty);
});

it("rejects malformed requests and expired or mismatched popup identities without querying folders", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  const request = { nonce: link.nonce, ticket: crypto.randomUUID(), offset: 0 };
  for (const detail of [
    request,
    "x".repeat(257),
    "{",
    "null",
    JSON.stringify({ ...request, extra: 1 }),
    JSON.stringify({ ...request, nonce: "old" }),
    JSON.stringify({ ...request, ticket: "bad" }),
    JSON.stringify({ ...request, offset: 3 }),
  ])
    ui.panel.dispatchEvent(new CustomEvent(folderRequestEvent, { detail }));
  for (const offset of [NaN, -16, 1, 1.5, Number.MAX_SAFE_INTEGER])
    await expect(readerFolderPage(link, offset)).rejects.toThrow(
      foldersUnavailable,
    );
  await expect(
    readerFolderPage({ ...link, nonce: crypto.randomUUID() }, 0),
  ).rejects.toThrow(foldersUnavailable);
  const other = { ...identity, library: "library:" + crypto.randomUUID() };
  await expect(
    readerFolderPage({ ...link, identity: other }, 0),
  ).rejects.toThrow(foldersUnavailable);
  ui.button.onclick();
  ui.button.onclick();
  await expect(readerFolderPage(link, 0)).rejects.toThrow(foldersUnavailable);
  expect(ui.folders).not.toHaveBeenCalled();
});

/** Hold a synthetic folder reply or start notification for a race test.
 * @returns A promise with an explicit release point.
 */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((release) => {
    resolve = release;
  });
  return { resolve, promise };
}

it.each(["stop", "relink", "account", "marker", "panel", "origin", "reload"])(
  "drops pending results on %s and ignores a previous ticket",
  async (change) => {
    const ui = reader();
    ui.button.onclick();
    const link = await inspectReader();
    const replies: unknown[] = [];
    ui.panel.addEventListener(folderRequestEvent, (event) => {
      const { ticket } = JSON.parse((event as CustomEvent<string>).detail) as {
        ticket: string;
      };
      ui.panel.addEventListener(folderReplyPrefix + ticket, (answer) => {
        replies.push((answer as CustomEvent<unknown>).detail);
      });
    });
    const start = deferred<undefined>();
    const late = deferred<typeof page>();
    ui.folders.mockImplementationOnce(() => {
      start.resolve(undefined);
      return late.promise;
    });
    const pending = expect(readerFolderPage(link, 0)).rejects.toThrow(
      foldersUnavailable,
    );
    await start.promise;
    ui.panel.dispatchEvent(
      new CustomEvent(folderReplyPrefix + crypto.randomUUID(), {
        detail: JSON.stringify(page),
      }),
    );
    await expect(readerFolderPage(link, 0)).rejects.toThrow(foldersUnavailable);
    if (change === "account") ui.current.mockReturnValue(false);
    if (change === "marker") ui.panel.dataset["openpaperReceiver"] = "{}";
    if (change === "origin")
      vi.stubGlobal("location", { origin: "https://other.example" });
    if (change === "panel")
      vi.stubGlobal("document", { getElementById: () => new EventTarget() });
    if (change === "reload") window.dispatchEvent(new Event("pagehide"));
    if (change === "stop" || change === "relink") ui.button.onclick();
    if (change === "relink") ui.button.onclick();
    late.resolve(page);
    await pending;
    expect(replies).not.toContain(JSON.stringify(page));
    expect(ui.download.click).not.toHaveBeenCalled();
  },
);

it("expires promptly for older readers and releases listeners for the next request", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  retireReceiver(ui.root);
  ui.panel.dataset["openpaperReceiver"] = link.marker;
  vi.useFakeTimers();
  const pending = expect(readerFolderPage(link, 0)).rejects.toThrow(
    foldersUnavailable,
  );
  await vi.advanceTimersByTimeAsync(folderTimeout);
  await pending;
  expect(vi.getTimerCount()).toBe(0);
  expect(ui.folders).not.toHaveBeenCalled();
});

it("rejects malformed, excessive or unrelated folder data at the isolated-frame and popup boundaries", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  retireReceiver(ui.root);
  ui.panel.dataset["openpaperReceiver"] = link.marker;
  let detail: unknown;
  ui.panel.addEventListener(folderRequestEvent, (event) => {
    const { ticket } = JSON.parse((event as CustomEvent<string>).detail) as {
      ticket: string;
    };
    ui.panel.dispatchEvent(
      new CustomEvent(folderReplyPrefix + ticket, { detail }),
    );
  });
  const choices = (entry: unknown) =>
    JSON.stringify({ choices: [entry], more: false });
  for (detail of [
    page,
    "{",
    "null",
    "x".repeat(20_481),
    JSON.stringify({ ...page, note: "extra" }),
    JSON.stringify({ ...empty, more: true }),
    JSON.stringify({
      choices: Array.from({ length: 17 }, () => choice),
      more: false,
    }),
    JSON.stringify({
      choices: [choice, { ...choice, title: "Folder 2" }],
      more: false,
    }),
    choices(null),
    choices({ ...choice, note: "extra" }),
    ...[
      "item:11111111-1111-4111-8111-111111111111",
      "folder:00000000-0000-0000-0000-000000000000",
      "folder:ffffffff-ffff-ffff-ffff-ffffffffffff",
      "folder:oops",
    ].map((id) => choices({ ...choice, id })),
    ...["Folder 2", "研究\n · Folder 1", "雪".repeat(170) + " · Folder 1"].map(
      (title) => choices({ ...choice, title }),
    ),
  ])
    await expect(readerFolderPage(link, 0)).rejects.toThrow(foldersUnavailable);
  detail = JSON.stringify(page);
  expect(await readerFolderPage(link, 0)).toEqual(page);
});

it("rejects document replacement at preflight, receipt and postflight", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  for (const wrong of [0, 1, 2]) {
    let n = 0;
    execute.mockImplementation(async (call) => [
      {
        result: await serialized(call),
        documentId: n++ === wrong ? "new" : doc,
      },
    ]);
    await expect(readerFolderPage(link, 0)).rejects.toThrow(foldersUnavailable);
  }
  const { documentId: omitted, ...fallback } = link;
  expect(omitted).toBe(doc);
  execute.mockImplementation(async (call) => [
    { result: await serialized(call) },
  ]);
  expect(await readerFolderPage(fallback, 0)).toEqual(page);
  expect(execute.mock.lastCall?.[0].target).toEqual({ tabId: 9 });
});
