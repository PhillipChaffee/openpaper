import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { stagePage, type Draft } from "./extension-capture";
import type { NativePort } from "./native";
import type { CapturePermission } from "./capture-consent";
import { readRow } from "./storage";
import { capture, initializeStore } from "./web";

vi.mock("./web", async (importOriginal) => {
  const original = await importOriginal<typeof import("./web")>();
  return { ...original, initializeStore: vi.fn(original.initializeStore) };
});

const outbox = "extension-outbox";
const connectNative = vi.fn<(name: string) => NativePort>();
const getAll = vi.fn<() => Promise<CapturePermission>>();
const browser = { runtime: { connectNative }, permissions: { getAll } };
const chrome = { runtime: { connectNative: vi.fn() } };
vi.stubGlobal("browser", browser);
vi.stubGlobal("chrome", chrome);
const { api, openLibrary, replay } = await import("./client");
await initializeStore({ module_or_path: browserStoreBinary() });

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("prefers the browser API and falls back to Chrome when it is absent", async () => {
  expect(api).toBe(browser);
  vi.stubGlobal("browser", undefined);
  vi.stubGlobal("chrome", chrome);
  vi.resetModules();
  expect((await import("./client")).api).toBe(chrome);
});

it("creates a library once, resolves concurrent first opens, and reuses the persisted identity", async () => {
  const connection = vi.spyOn(IDBDatabase.prototype, "close");
  const generate = vi.spyOn(crypto, "randomUUID");
  const [first, second] = await Promise.all([openLibrary(), openLibrary()]);
  expect(first.library).toMatch(/^library:[\da-f-]+$/);
  expect(second.library).toBe(first.library);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(connection).not.toHaveBeenCalled();
  expect(first.db).not.toBe(second.db);
  first.db.close();
  second.db.close();
  const reopened = await openLibrary();
  expect(reopened.library).toBe(first.library);
  reopened.db.close();
});

it("waits for initialization and retries both initialization and database-open failures", async () => {
  const open = vi.spyOn(indexedDB, "open");
  const failure = new Error("Wasm unavailable");
  vi.mocked(initializeStore).mockRejectedValueOnce(failure);
  await expect(openLibrary()).rejects.toBe(failure);
  expect(open).not.toHaveBeenCalled();
  const blocked = new DOMException("First open failed", "QuotaExceededError");
  open.mockImplementationOnce(() => {
    throw blocked;
  });
  await expect(openLibrary()).rejects.toBe(blocked);
  const { db, library } = await openLibrary();
  expect(library).toMatch(/^library:/);
  expect(open).toHaveBeenLastCalledWith("openpaper-extension", 1);
  db.close();
});

it("allows a blocked-open notification to wait for a usable connection", async () => {
  const open = indexedDB.open.bind(indexedDB);
  vi.spyOn(indexedDB, "open").mockImplementationOnce((name, version) => {
    const request = open(name, version);
    queueMicrotask(() => {
      request.dispatchEvent(new IDBVersionChangeEvent("blocked"));
    });
    return request;
  });
  const { db, library } = await openLibrary();
  expect(library).toMatch(/^library:/);
  db.close();
});

it("closes a connection after a read failure and retries from an unopened library", async () => {
  const failure = new Error("Configuration unavailable");
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementationOnce(() => {
    throw failure;
  });
  const close = vi.spyOn(IDBDatabase.prototype, "close");
  await expect(openLibrary()).rejects.toBe(failure);
  expect(close).toHaveBeenCalledOnce();
  const { db, library } = await openLibrary();
  expect(library).toMatch(/^library:/);
  db.close();
});

it("closes a connection when the initial write fails without a competing winner", async () => {
  const failure = new DOMException("Full", "QuotaExceededError");
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
    throw failure;
  });
  const close = vi.spyOn(IDBDatabase.prototype, "close");
  await expect(openLibrary()).rejects.toBe(failure);
  expect(close).toHaveBeenCalledOnce();
  const { db, library } = await openLibrary();
  expect(await readRow(db, ["extension-configuration"], "library")).toBe(
    library,
  );
  db.close();
});

/** Record the listener used by the real native sender and answer its Status request.
 * @param receipt - Serialized receipt returned by a synthetic receiver.
 * @returns A port reporting an already-published capture.
 */
function confirmedPort(receipt: Uint8Array) {
  type Listener = Parameters<NativePort["onMessage"]["addListener"]>[0];
  let listener: Listener | undefined;
  const onMessage = {
    addListener: vi.fn((callback: Listener) => {
      listener = callback;
    }),
    removeListener: vi.fn(() => {
      listener = undefined;
    }),
  };
  return {
    onMessage,
    onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
    postMessage: vi.fn(() => {
      listener?.(
        JSON.parse(
          new TextDecoder().decode(receipt),
        ) as Parameters<Listener>[0],
      );
    }),
    disconnect: vi.fn(),
  };
}

it("holds one replay lock, preserves drafts after failures, and recovers native and local receipts", async () => {
  const { db, library } = await openLibrary();
  const request = vi.fn(
    async (_name: string, run: () => Promise<Uint8Array[]>) => run(),
  );
  vi.stubGlobal("navigator", { locks: { request } });
  await stagePage(db, library, { url: "https://example.org/local" });
  const id = await stagePage(
    db,
    { desktop: library },
    { url: "https://example.org/native" },
  );
  const draft = (await readRow(db, [outbox, id], "pending")) as Draft;
  const failed = vi.fn();
  const unavailable = new Error("Replay lock unavailable");
  request.mockRejectedValueOnce(unavailable);
  await expect(replay(db, failed)).rejects.toBe(unavailable);
  expect(connectNative).not.toHaveBeenCalled();
  const denied = new Error("Native connection unavailable");
  connectNative.mockImplementationOnce(() => {
    throw denied;
  });
  const local = await replay(db, failed);
  expect(local).toHaveLength(1);
  expect(failed).toHaveBeenCalledWith(id, denied);
  expect(await readRow(db, [outbox, id], "pending")).toEqual(draft);
  const { receipt } = await capture(db, draft);
  if (!receipt) throw new Error("Synthetic native receipt missing");
  const port = confirmedPort(receipt);
  connectNative.mockReturnValueOnce(port);
  const receipts = await replay(db);
  expect(receipts).toHaveLength(2);
  expect(receipts).toContainEqual(receipt);
  expect(receipts).toContainEqual(local[0]);
  expect(await replay(db)).toEqual(receipts);
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenLastCalledWith(
    "openpaper-extension-replay",
    expect.any(Function),
  );
  expect(connectNative).toHaveBeenCalledTimes(2);
  expect(connectNative).toHaveBeenLastCalledWith("org.openpaper.capture");
  expect(port.disconnect).toHaveBeenCalledOnce();
  expect(port.onMessage.removeListener).toHaveBeenCalledOnce();
  expect(port.onDisconnect.removeListener).toHaveBeenCalledOnce();
  db.close();
});

it("checks Firefox consent on startup replay without requesting it and continues local replay", async () => {
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, run: () => Promise<Uint8Array[]>) => run(),
    },
  });
  vi.stubGlobal("location", { protocol: "moz-extension:" });
  const { db, library } = await openLibrary();
  const id = await stagePage(
    db,
    { desktop: library },
    { url: "https://example.org/desktop" },
  );
  const draft = (await readRow(db, [outbox, id], "pending")) as Draft;
  await stagePage(db, library, { url: "https://example.org/local" });
  getAll.mockResolvedValueOnce({
    permissions: ["nativeMessaging"],
    data_collection: ["websiteContent"],
  });
  const failed = vi.fn();
  const local = await replay(db, failed);
  expect(local).toHaveLength(1);
  expect(connectNative).not.toHaveBeenCalled();
  expect(failed.mock.calls[0]?.[0]).toBe(id);
  expect(String(failed.mock.calls[0]?.[1])).toContain(
    "Firefox data sharing permission",
  );
  expect(await readRow(db, [outbox, id], "pending")).toEqual(draft);
  getAll.mockResolvedValue({
    permissions: ["nativeMessaging"],
    data_collection: ["browsingActivity", "websiteContent"],
  });
  const { receipt } = await capture(db, draft);
  if (!receipt) throw Error("Expected receipt");
  connectNative.mockReturnValueOnce(confirmedPort(receipt));
  expect(await replay(db)).toContainEqual(receipt);
  expect(connectNative).toHaveBeenCalledOnce();
  db.close();
});
