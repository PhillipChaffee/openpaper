import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { SessionRejected, verifiedIdentity } from "./session";
import type { CapturePermission } from "./capture-consent";
import { receiveLinkedCapture } from "./connected-capture";
import { mountReceiver, retireReceiver } from "./reader-receiver";
import {
  deliverToReader,
  inspectReader,
  readerSetting,
  setReaderLink,
} from "./extension-reader-link";

type Injection = {
  target: { tabId: number; documentIds?: string[] };
  func: (...args: unknown[]) => unknown;
  args?: unknown[];
};
const { query, executeScript, getAll } = vi.hoisted(() => ({
  query: vi.fn<() => Promise<{ id?: number; incognito?: boolean }[]>>(),
  getAll: vi.fn<() => Promise<CapturePermission>>(),
  executeScript:
    vi.fn<
      (call: Injection) => Promise<{ result: unknown; documentId?: string }[]>
    >(),
}));
vi.mock("./client", () => ({
  api: {
    tabs: { query },
    scripting: { executeScript },
    permissions: { getAll },
  },
}));
vi.mock("./connected-capture", () => ({ receiveLinkedCapture: vi.fn() }));
await initializeStore({ module_or_path: browserStoreBinary() });
const receive = vi.mocked(receiveLinkedCapture);
const id = "11111111-1111-4111-8111-111111111111";
const identity = {
  server: "server:" + id,
  account: "account:" + id,
  library: "library:" + id,
  device: "device:" + id,
  epoch: "incarnation:" + id,
};
const origin = "https://reader.example.test";
const body = "immutable request";
const bytes = new TextEncoder().encode("verified receipt");
const noReceipt = "No receipt";
const notLinked = "allow extension saves";
const invitation = "Invalid reader invitation";
const changed = "reader changed";

beforeEach(() => {
  vi.resetAllMocks();
  query.mockResolvedValue([{ id: 7 }]);
  executeScript.mockImplementation(async (call) => [
    {
      documentId: "doc-7",
      result: await call.func(...(call.args ?? [])),
    },
  ]);
  receive.mockResolvedValue(bytes);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Exercise the actual sender script and receiver using ordinary DOM events.
 * @returns Observable opt-in controls and the reader selection.
 */
function reader() {
  const host = { isSecureContext: true };
  vi.stubGlobal("window", Object.assign(host, { top: host }));
  vi.stubGlobal("location", { origin });
  const button = { textContent: "", onclick: () => {}, setAttribute: vi.fn() };
  const status = { textContent: "" };
  const panel = Object.assign(new EventTarget(), {
    dataset: {},
    isConnected: true,
    hidden: true,
    querySelector: (tag: string) => (tag === "button" ? button : status),
  });
  vi.stubGlobal("document", { getElementById: () => panel });
  const current = vi.fn(() => true);
  const recheck = vi.fn(async () => {});
  const download = { disabled: false, click: vi.fn() };
  const root = panel as unknown as HTMLElement;
  const mount = () =>
    mountReceiver(root, {
      identity,
      folders: vi.fn(),
      tags: vi.fn(),
      current,
      recheck,
      download: download as unknown as HTMLButtonElement,
    });
  mount();
  return { root, panel, button, status, current, recheck, download, mount };
}

it("needs a deliberate opt-in, scopes delivery to one document and retires its invitation", async () => {
  const ui = reader();
  await expect(inspectReader()).rejects.toThrow(notLinked);
  ui.button.onclick();
  const link = await inspectReader();
  expect(link).toMatchObject({
    tabId: 7,
    origin,
    identity,
    documentId: "doc-7",
  });
  expect(JSON.parse(link.marker)).toEqual({ identity, nonce: link.nonce });
  expect(await deliverToReader(link, body)).toEqual(bytes);
  expect(executeScript.mock.calls.at(-1)?.[0].target).toEqual({
    tabId: 7,
    documentIds: ["doc-7"],
  });
  expect(receive).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ identity }),
    body,
  );
  expect(ui.status.textContent).toContain("Article saved");
  expect(ui.download.click).toHaveBeenCalledOnce();
  ui.button.onclick();
  await expect(deliverToReader(link, body)).rejects.toThrow(changed);
  ui.button.onclick();
  await expect(deliverToReader(link, body)).rejects.toThrow(changed);
  expect(receive).toHaveBeenCalledOnce();
  retireReceiver(ui.root);
  expect(ui.panel.hidden).toBe(true);
  expect(ui.panel.dataset).toEqual({});
});

it("keeps a guarded link across popup restarts and strips unknown identity fields", async () => {
  const name = crypto.randomUUID();
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  let db = await openStore(name, () => {});
  try {
    expect((await readerSetting(db)).link).toBeUndefined();
    await setReaderLink(db, 0, link);
    db.close();
    db = await openStore(name, () => {});
    expect(await readerSetting(db)).toEqual({ generation: 1, link });
    await expect(setReaderLink(db, 0, null)).rejects.toThrow("generation");
    await setReaderLink(db, 1, null);
    expect((await readerSetting(db)).link).toBeUndefined();
    expect(verifiedIdentity({ ...identity, extra: true })).toEqual(identity);
    expect(() => verifiedIdentity(null)).toThrow("Invalid session");
    expect(() => verifiedIdentity({ ...identity, library: false })).toThrow();
    expect(() => verifiedIdentity({ ...identity, device: 0 })).toThrow();
  } finally {
    db.close();
  }
});

it("rejects malformed or insecure invitations before leaving the extension", async () => {
  const ui = reader();
  query.mockResolvedValueOnce([]);
  await expect(inspectReader()).rejects.toThrow(notLinked);
  ui.button.onclick();
  const link = await inspectReader();
  const probe = (value: string, marker = link.marker) =>
    executeScript.mockResolvedValueOnce([
      { result: { origin: value, marker } },
    ]);
  for (const value of [
    "http://elsewhere.test",
    "file:///article",
    origin + "/other",
  ]) {
    probe(value);
    await expect(inspectReader()).rejects.toThrow(invitation);
  }
  probe(origin, JSON.stringify({ identity, nonce: "short" }));
  await expect(inspectReader()).rejects.toThrow(invitation);
  probe(origin, JSON.stringify({ identity, nonce: link.nonce, extra: 1 }));
  await expect(inspectReader()).rejects.toThrow(invitation);
  probe(origin, "x".repeat(2048));
  await expect(inspectReader()).rejects.toThrow(invitation);
  query.mockResolvedValueOnce([{ id: -1 }]);
  await expect(inspectReader()).rejects.toThrow(invitation);
  probe("http://127.0.0.1:8742");
  const local = await inspectReader();
  expect(local.documentId).toBeUndefined();
  await expect(deliverToReader(local, body)).rejects.toThrow(changed);
  expect(receive).not.toHaveBeenCalled();
});

it("checks the origin and invitation again inside the destination frame", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  for (const replace of [
    () => vi.stubGlobal("location", { origin: "https://other.example.test" }),
    () => vi.stubGlobal("document", { getElementById: () => null }),
    () => {
      ui.button.onclick();
    },
  ]) {
    vi.stubGlobal("location", { origin });
    vi.stubGlobal("document", { getElementById: () => ui.panel });
    executeScript.mockImplementationOnce(async (call) => {
      const result = await call.func(...(call.args ?? []));
      replace();
      return [{ result }];
    });
    await expect(deliverToReader(link, body)).rejects.toThrow(noReceipt);
  }
  expect(receive).not.toHaveBeenCalled();
});

it("returns only a failure signal on a rejected session or invalid request", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  receive
    .mockRejectedValueOnce(new SessionRejected())
    .mockRejectedValueOnce(Error());
  await expect(deliverToReader(link, body)).rejects.toThrow(noReceipt);
  await expect(deliverToReader(link, body)).rejects.toThrow(noReceipt);
  expect(ui.recheck).toHaveBeenCalledOnce();
  expect(ui.download.click).not.toHaveBeenCalled();
  ui.download.disabled = true;
  expect(await deliverToReader(link, body)).toEqual(bytes);
  expect(ui.download.click).not.toHaveBeenCalled();
});

it("serializes deliveries and drops the reply after the account changes", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  let finish = () => {};
  receive.mockImplementationOnce(async (view) => {
    view.check();
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return bytes;
  });
  const current = deliverToReader(link, body);
  await vi.waitFor(() => {
    expect(receive).toHaveBeenCalledOnce();
  });
  await expect(deliverToReader(link, body)).rejects.toThrow(noReceipt);
  ui.current.mockReturnValue(false);
  finish();
  await expect(current).rejects.toThrow(noReceipt);
  expect(ui.download.click).not.toHaveBeenCalled();
  ui.button.onclick();
  expect(ui.panel.hidden).toBe(false);
});

it("ignores unrelated page events, malformed notices and inactive receivers", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  const valid = { nonce: link.nonce, ticket: id, body };
  const dispatch = (detail: unknown) =>
    ui.panel.dispatchEvent(new CustomEvent("openpaper-capture-v1", { detail }));
  for (const detail of [
    4,
    "x".repeat(8_388_609),
    "{",
    "null",
    "{}",
    JSON.stringify({ ...valid, ticket: 0 }),
    JSON.stringify({ ...valid, ticket: "bad" }),
    JSON.stringify({ ...valid, body: null }),
    JSON.stringify({ ...valid, body: "x".repeat(4_194_305) }),
  ])
    dispatch(detail);
  ui.panel.isConnected = false;
  dispatch(JSON.stringify(valid));
  expect(receive).not.toHaveBeenCalled();
  vi.stubGlobal("window", { top: {} });
  ui.mount();
  expect(ui.panel.hidden).toBe(true);
  const host = { isSecureContext: false };
  vi.stubGlobal("window", Object.assign(host, { top: host }));
  ui.mount();
  expect(ui.panel.hidden).toBe(true);
});

it("times out without a receipt if the linked reader stops listening", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  ui.current.mockReturnValue(false);
  vi.useFakeTimers();
  const pending = expect(deliverToReader(link, body)).rejects.toThrow(
    noReceipt,
  );
  await vi.advanceTimersByTimeAsync(21_000);
  await pending;
});

it("blocks private reader linking and fences payload delivery after Firefox revocation", async () => {
  reader().button.onclick();
  query.mockResolvedValueOnce([{ id: 7, incognito: true }]);
  await expect(inspectReader()).rejects.toThrow("private browsing");
  expect(executeScript).not.toHaveBeenCalled();
  const link = await inspectReader();
  vi.stubGlobal("location", { origin, protocol: "moz-extension:" });
  getAll.mockResolvedValueOnce({});
  await expect(deliverToReader(link, body)).rejects.toThrow(
    "Firefox data sharing permission",
  );
  expect(receive).not.toHaveBeenCalled();
});
