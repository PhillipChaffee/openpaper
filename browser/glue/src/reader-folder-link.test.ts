import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { inspectReader, readerFolderPage } from "./extension-reader-link";
import { retireReceiver } from "./reader-receiver";
import {
  folderRequestEvent,
  folderReplyPrefix,
  folderTimeout,
  foldersUnavailable,
} from "./linked-folder-protocol";
import {
  deferred,
  observeFolderReplies,
  reader,
  origin,
  identity,
  page,
  choice,
  serialized,
  type Injection,
} from "./reader-folder-frame-fixture";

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
const empty = { choices: [], more: false };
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
    deadline: expect.any(Number) as unknown,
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
  const request = {
    nonce: link.nonce,
    ticket: crypto.randomUUID(),
    offset: 0,
    deadline: Date.now() + folderTimeout,
  };
  for (const detail of [
    request,
    "x".repeat(257),
    "{",
    "null",
    JSON.stringify({ ...request, extra: 1 }),
    JSON.stringify({ ...request, nonce: "old" }),
    JSON.stringify({ ...request, ticket: "bad" }),
    JSON.stringify({ ...request, offset: 3 }),
    JSON.stringify({ ...request, deadline: Date.now() - 1 }),
    JSON.stringify({ ...request, deadline: "later" }),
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

it.each(["stop", "relink", "account", "marker", "panel", "origin", "reload"])(
  "drops pending results on %s and ignores a previous ticket",
  async (change) => {
    const ui = reader();
    ui.button.onclick();
    const link = await inspectReader();
    const replies = observeFolderReplies(ui.panel);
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

it("counts delayed preflight against the reader's deadline before publishing a local result", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  vi.useFakeTimers();
  const replies = observeFolderReplies(ui.panel);
  const delayed = deferred<undefined>();
  const names = deferred<typeof page>();
  execute.mockImplementationOnce(async (call) => {
    const result = await serialized(call);
    await delayed.promise;
    return [{ result, documentId: doc }];
  });
  ui.folders.mockReturnValueOnce(names.promise);
  const pending = expect(readerFolderPage(link, 0)).rejects.toThrow(
    foldersUnavailable,
  );
  await vi.advanceTimersByTimeAsync(folderTimeout - 100);
  delayed.resolve(undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.folders).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(100);
  await pending;
  names.resolve(page);
  await vi.advanceTimersByTimeAsync(0);
  expect(replies).toEqual([""]);
  expect(vi.getTimerCount()).toBe(0);
});

it("discards an oversized invitation inside the isolated probe", async () => {
  const ui = reader();
  ui.panel.dataset["openpaperReceiver"] = "x".repeat(1025);
  let observed: unknown;
  execute.mockImplementationOnce(async (call) => {
    observed = await serialized(call);
    return [{ result: observed, documentId: doc }];
  });
  await expect(inspectReader()).rejects.toThrow("Invalid reader invitation");
  expect(observed).toEqual({ origin, marker: null });
});

it("caps an untrusted future deadline at the reader's local two-second limit", async () => {
  const ui = reader();
  ui.button.onclick();
  const { nonce } = await inspectReader();
  vi.useFakeTimers();
  const replies = observeFolderReplies(ui.panel);
  const names = deferred<typeof page>();
  ui.folders.mockReturnValueOnce(names.promise);
  ui.panel.dispatchEvent(
    new CustomEvent(folderRequestEvent, {
      detail: JSON.stringify({
        nonce,
        ticket: crypto.randomUUID(),
        offset: 0,
        deadline: Number.MAX_SAFE_INTEGER,
      }),
    }),
  );
  expect(ui.folders).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(folderTimeout);
  names.resolve(page);
  await vi.advanceTimersByTimeAsync(0);
  expect(replies).toEqual([""]);
  expect(vi.getTimerCount()).toBe(0);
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
