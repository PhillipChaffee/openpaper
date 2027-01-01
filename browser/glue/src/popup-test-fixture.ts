import { afterEach, beforeEach, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import type { openLibrary as open, replay as resume } from "./client";
import type { stagePage as stage } from "./extension-capture";
import type { PageSnapshot } from "./extension-page";
import type { readRow as read } from "./storage";
import type { CapturePermission } from "./capture-consent";

/** Model synchronous browser listener registration and delivery.
 * @returns An observable listener set and its event dispatcher.
 */
function tabEvent<Args extends unknown[]>() {
  const listeners = new Set<(...args: Args) => void>();
  return {
    listeners,
    addListener: (fn: (...args: Args) => void) => {
      listeners.add(fn);
    },
    removeListener: (fn: (...args: Args) => void) => {
      listeners.delete(fn);
    },
    emit: (...args: Args) => {
      for (const fn of listeners) fn(...args);
    },
  };
}
export const tabEvents = {
  onActivated: tabEvent<[{ tabId: number; windowId: number }]>(),
  onUpdated: tabEvent<[number, { url?: string; status?: string }]>(),
  onRemoved: tabEvent<[number]>(),
};
const {
  openLibrary,
  replay,
  stagePage,
  readRow,
  query,
  executeScript,
  contains,
  request,
  getAll,
  addListener,
} = vi.hoisted(() => ({
  openLibrary: vi.fn<typeof open>(),
  replay: vi.fn<typeof resume>(),
  stagePage: vi.fn<typeof stage>(),
  readRow: vi.fn<typeof read>(),
  query:
    vi.fn<
      () => Promise<{ id?: number; incognito?: boolean; url?: string }[]>
    >(),
  executeScript:
    vi.fn<
      (call: {
        func: (...args: never[]) => unknown;
        args?: unknown[];
      }) => Promise<{ result?: unknown; documentId?: string }[]>
    >(),
  contains: vi.fn<() => Promise<boolean>>(),
  request: vi.fn<() => Promise<boolean>>(),
  getAll: vi.fn<() => Promise<CapturePermission>>(),
  addListener:
    vi.fn<(listener: (removed: { permissions?: string[] }) => void) => void>(),
}));
vi.mock("./client", () => ({
  api: {
    tabs: { query, ...tabEvents },
    scripting: { executeScript },
    permissions: { contains, request, getAll, onRemoved: { addListener } },
  },
  openLibrary,
  replay,
}));
vi.mock("./extension-capture", () => ({ stagePage }));
vi.mock("./storage", () => ({ readRow }));

const sourceTab = 42;
const hashLength = 64;
export const library = "library:11111111-1111-4111-8111-111111111111";
export const desktop = "library:22222222-2222-4222-8222-222222222222";
export const id = "capture:33333333-3333-4333-8333-333333333333";
export const item = "item:44444444-4444-4444-8444-444444444444";
export const permission = { permissions: ["nativeMessaging"] };
export const desktopReceipt = `Saved in desktop library ${desktop}.`;
export const snapshot: PageSnapshot = {
  title: "Page title",
  url: "https://example.org/article",
  text: "Selected text",
  selections: [{ quote: "Selected", range: ["0", "8"] }],
};

/** Serialize the confirmed capture fields consumed by the popup.
 * @param capture - Identity returned from the outbox.
 * @param destination - Frozen library selected during staging.
 * @returns Receipt bytes from replay.
 */
export function receipt(capture = id, destination = library) {
  const value = {
    capture,
    item,
    version: "v1",
    payload_hash: "0".repeat(hashLength),
    destination: { Local: destination },
  };
  const frame = { version: "v1", payload: { Receipt: value } };
  return new TextEncoder().encode(JSON.stringify(frame));
}

/** Create a clickable control whose handler the popup owns.
 * @returns Mutable surface used by the event wiring.
 */
function button() {
  return {
    disabled: true,
    hidden: true,
    onclick: () => Promise.resolve(),
    focus: vi.fn(),
  };
}

/** Track the live result region as it moves between capture actions.
 * @returns Result and both presentation slots.
 */
function resultControls() {
  const result = { parentElement: undefined as unknown };
  const quickResult = {
    append: vi.fn(() => {
      result.parentElement = quickResult;
    }),
  };
  const manualResult = {
    append: vi.fn(() => {
      result.parentElement = manualResult;
    }),
  };
  result.parentElement = quickResult;
  return { result, quickResult, manualResult };
}

class ReceiptNode {
  textContent = "";
  className = "";
  hidden = true;
  href = "";
  target = "";
  rel = "";
  dir = "";
  entries: ReceiptNode[] = [];
  isConnected = true;
  id = "";
  disabled = false;
  onclick = () => Promise.resolve();
  attributes = new Map<string, string>();
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  constructor(readonly tag: string) {}
  removeAttribute(name: string) {
    if (name === "href") this.href = "";
  }
  append(...nodes: ReceiptNode[]) {
    this.entries.push(...nodes);
  }
  replaceChildren(...nodes: ReceiptNode[]) {
    this.entries = nodes;
  }
}

const receiptList = () => ({
  entries: [] as ReceiptNode[],
  replaceChildren(fragment: ReceiptNode) {
    this.entries = fragment.entries;
  },
});

const selectionControls = (rows: ReceiptNode[]) =>
  rows.flatMap((row) =>
    row.entries.filter((control) => control.className === "select-passage"),
  );

/** Install the static popup DOM and controlled capture services.
 * @param reader - Optional connected reader panel in the same popup.
 * @returns Observable form, connection and output for each test.
 */
export function fixture(reader?: object) {
  const close = vi.fn();
  const db = { close } as unknown as IDBDatabase;
  openLibrary.mockResolvedValue({ db, library });
  const page = button(),
    save = button(),
    retry = button();
  const output = { textContent: "", scrollIntoView: vi.fn() };
  const { result, quickResult, manualResult } = resultControls();
  const form = {
    onsubmit: vi.fn<(event: { preventDefault(): void }) => void>(),
    querySelector: () => save,
  };
  const picker = { value: "", files: [] as File[], onchange: vi.fn() };
  const target = { value: "", oninput: vi.fn() };
  const destination = { textContent: "" };
  const attachment = { textContent: "" };
  const receipts = receiptList();
  const controls = {
    output,
    "#page": page,
    "#reader-actions": reader,
    "#retry": retry,
    form,
    "#attachment": picker,
    "#desktop": target,
    "#capture-destination": destination,
    "#capture-attachment": attachment,
    "input[type=url]": { value: snapshot.url, oninput: vi.fn() },
    "#save-options": { open: false, ontoggle: vi.fn() },
    "#capture-result": result,
    "#quick-result": quickResult,
    "#manual-result": manualResult,
    "#options-active": { textContent: "" },
    "#library-id": { textContent: "" },
    "#receipts": receipts,
    "#receipt-details": { open: false, ontoggle: () => {} },
    "#read-saved-page": new ReceiptNode("a"),
  };
  const focus = { activeElement: undefined as unknown, body: {} };
  vi.stubGlobal("document", {
    get activeElement() {
      return focus.activeElement;
    },
    body: focus.body,
    querySelector: (selector: keyof typeof controls) => controls[selector],
    querySelectorAll: (selector: string) =>
      selector === ".select-passage"
        ? selectionControls(receipts.entries)
        : [page, save],
    createDocumentFragment: () => new ReceiptNode("fragment"),
    createElement: (tag: string) => new ReceiptNode(tag),
  });
  const view = { page, save, retry, picker, target, receipts, focus };
  return { close, db, ...controls, ...view };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.resetModules();
  const { default: initialize } =
    await import("../../../target/browser-store/openpaper_browser");
  await initialize({ module_or_path: browserStoreBinary() });
  replay.mockResolvedValue([]);
  stagePage.mockResolvedValue(id);
  readRow.mockResolvedValue(undefined);
  query.mockResolvedValue([{ id: sourceTab }]);
  executeScript.mockResolvedValue([{ result: snapshot }]);
  contains.mockResolvedValue(true);
  request.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllGlobals());

export {
  openLibrary,
  replay,
  stagePage,
  readRow,
  query,
  executeScript,
  contains,
  request,
  getAll,
  addListener,
};
