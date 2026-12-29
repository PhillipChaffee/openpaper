import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { openLibrary as open, replay as resume } from "./client";
import type { stagePage as stage } from "./extension-capture";
import type { readActivePage } from "./extension-page";
import type { readRow as read } from "./storage";

type Snapshot = ReturnType<typeof readActivePage>;
const {
  openLibrary,
  replay,
  stagePage,
  readRow,
  query,
  executeScript,
  contains,
  request,
  addListener,
} = vi.hoisted(() => ({
  openLibrary: vi.fn<typeof open>(),
  replay: vi.fn<typeof resume>(),
  stagePage: vi.fn<typeof stage>(),
  readRow: vi.fn<typeof read>(),
  query: vi.fn<() => Promise<{ id?: number }[]>>(),
  executeScript: vi.fn<() => Promise<{ result?: Snapshot }[]>>(),
  contains: vi.fn<() => Promise<boolean>>(),
  request: vi.fn<() => Promise<boolean>>(),
  addListener:
    vi.fn<(listener: (removed: { permissions?: string[] }) => void) => void>(),
}));
vi.mock("./client", () => ({
  api: {
    tabs: { query },
    scripting: { executeScript },
    permissions: { contains, request, onRemoved: { addListener } },
  },
  openLibrary,
  replay,
}));
vi.mock("./extension-capture", () => ({ stagePage }));
vi.mock("./storage", () => ({ readRow }));

const library = "library:extension";
const desktop = "library:desktop";
const id = "capture:current";
const permission = { permissions: ["nativeMessaging"] };
const desktopReceipt = `Saved in desktop library ${desktop} · item:${id}`;
const snapshot: Snapshot = {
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
function receipt(capture = id, destination = library) {
  const value = {
    capture,
    item: `item:${capture}`,
    destination: { Local: destination },
  };
  const frame = { payload: { Receipt: value } };
  return new TextEncoder().encode(JSON.stringify(frame));
}

/** Create a clickable control whose handler the popup owns.
 * @returns Mutable surface used by the event wiring.
 */
function button() {
  return { disabled: true, hidden: true, onclick: () => Promise.resolve() };
}

/** Install the static popup DOM and controlled capture services.
 * @returns Observable form, connection and output for each test.
 */
function fixture() {
  const close = vi.fn();
  const db = { close } as unknown as IDBDatabase;
  openLibrary.mockResolvedValue({ db, library });
  const page = button(),
    save = button(),
    retry = button();
  const output = { textContent: "" };
  const form = {
    onsubmit: vi.fn<(event: { preventDefault(): void }) => void>(),
  };
  const picker = { value: "", files: [] as File[] };
  const target = { value: "" };
  const receipts = { replaceChildren: vi.fn() };
  const controls = {
    output,
    "#page": page,
    "#retry": retry,
    form,
    "#attachment": picker,
    "#desktop": target,
    "input[type=url]": { value: snapshot.url },
    "#receipts": receipts,
  };
  vi.stubGlobal("document", {
    querySelector: (selector: keyof typeof controls) => controls[selector],
    querySelectorAll: () => [page, save],
    createDocumentFragment: () => {
      const entries: { textContent: string }[] = [];
      return {
        entries,
        append: (entry: { textContent: string }) => entries.push(entry),
      };
    },
    createElement: () => ({ textContent: "" }),
  });
  const view = { page, save, retry, picker, target, receipts };
  return { close, db, ...controls, ...view };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.resetModules();
  replay.mockResolvedValue([]);
  stagePage.mockResolvedValue(id);
  readRow.mockResolvedValue(undefined);
  query.mockResolvedValue([{ id: 42 }]);
  executeScript.mockResolvedValue([{ result: snapshot }]);
  contains.mockResolvedValue(true);
  request.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllGlobals());

it("recovers first-use failures and renders durable receipts and pending quota remediation", async () => {
  const view = fixture();
  openLibrary.mockRejectedValueOnce(new Error("Opening failed"));
  await import("./popup");
  expect(view.output.textContent).toMatch(
    /Library unavailable.*Opening failed/,
  );
  await view.page.onclick();
  expect(stagePage).not.toHaveBeenCalled();
  expect(view.retry.hidden).toBe(false);
  replay.mockImplementationOnce((_db, failed) => {
    failed?.("capture:full", new DOMException("Full", "QuotaExceededError"));
    failed?.("capture:unknown", undefined);
    failed?.("capture:replayed", new Error("Raced"));
    return Promise.resolve([receipt()]);
  });
  readRow
    .mockResolvedValueOnce({ native: false })
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(receipt());
  await view.retry.onclick();
  expect(view.receipts.replaceChildren).toHaveBeenCalledWith(
    expect.objectContaining({
      entries: [{ textContent: "item:" + id + " · " + library }],
    }),
  );
  expect(view.output.textContent).toContain("Destination " + library);
  expect(view.output.textContent).toContain(
    "capture:unknown, capture:replayed",
  );
  expect(view.output.textContent).toContain("Free device storage");
  expect(view.page.disabled).toBe(false);
  expect(view.retry.hidden).toBe(true);
  expect(view.close).toHaveBeenCalledOnce();
});

it("preserves an attachment through staging quota failure and consumes it only after staging", async () => {
  const view = fixture();
  await import("./popup");
  const file = new File(["body"], "attachment.txt");
  view.picker.files = [file];
  view.picker.value = file.name;
  stagePage.mockRejectedValueOnce(
    new DOMException("Full", "QuotaExceededError"),
  );
  const preventDefault = vi.fn();
  view.form.onsubmit({ preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  await vi.waitFor(() => {
    expect(view.save.disabled).toBe(false);
  });
  expect(view.output.textContent).toContain("Choose a smaller attachment");
  expect(view.picker.value).toBe(file.name);
  replay.mockResolvedValueOnce([receipt()]);
  view.form.onsubmit({ preventDefault });
  await vi.waitFor(() => {
    expect(view.save.disabled).toBe(false);
  });
  expect(stagePage).toHaveBeenLastCalledWith(view.db, library, {
    url: snapshot.url,
    file,
  });
  expect(view.picker.value).toBe("");
  expect(view.output.textContent).toContain("Saved in extension library");
  expect(view.close).toHaveBeenCalledTimes(3);
});

it("reads the active tab and preserves a replacement attachment chosen during staging", async () => {
  const view = fixture();
  await import("./popup");
  const first = new File(["one"], "first.txt");
  const second = new File(["two"], "second.txt");
  view.picker.files = [first];
  stagePage.mockImplementationOnce(() => {
    view.picker.files = [second];
    view.picker.value = second.name;
    return Promise.resolve(id);
  });
  replay.mockResolvedValueOnce([receipt()]);
  await view.page.onclick();
  expect(query).toHaveBeenCalledWith({ active: true, currentWindow: true });
  expect(executeScript).toHaveBeenCalledWith({
    target: { tabId: 42 },
    func: (await import("./extension-page")).readActivePage,
  });
  expect(stagePage).toHaveBeenCalledWith(view.db, library, {
    ...snapshot,
    file: first,
  });
  expect(view.picker.value).toBe(second.name);
  expect(request).not.toHaveBeenCalled();
});

it("explains missing page access and preserves other injection errors", async () => {
  const view = fixture();
  await import("./popup");
  executeScript.mockRejectedValueOnce(
    new Error("Cannot access contents of url"),
  );
  await view.page.onclick();
  expect(view.output.textContent).toMatch(/Open Openpaper from the toolbar/);
  executeScript.mockRejectedValueOnce(new Error("Other injection failure"));
  await view.page.onclick();
  expect(view.output.textContent).toBe("Error: Other injection failure");
  const unavailable = "Page unavailable. Use Save URL";
  executeScript.mockResolvedValueOnce([]).mockResolvedValueOnce([{}]);
  await view.page.onclick();
  expect(view.output.textContent).toContain(unavailable);
  await view.page.onclick();
  expect(view.output.textContent).toContain(unavailable);
  query.mockResolvedValueOnce([]).mockResolvedValueOnce([{}]);
  await view.page.onclick();
  expect(view.output.textContent).toContain(unavailable);
  await view.page.onclick();
  expect(view.output.textContent).toContain(unavailable);
  expect(view.page.disabled).toBe(false);
  expect(stagePage).not.toHaveBeenCalled();
});

it("requests desktop permission within the click gesture and re-requests a revoked grant only on Retry", async () => {
  const view = fixture();
  await import("./popup");
  view.target.value = " " + desktop + " ";
  request.mockResolvedValueOnce(false);
  const denied = view.page.onclick();
  expect(request).toHaveBeenCalledWith(permission);
  expect(query).not.toHaveBeenCalled();
  await denied;
  expect(view.output.textContent).toMatch(/Desktop host access was declined/);
  expect(view.retry.hidden).toBe(true);
  replay.mockImplementationOnce((_db, failed) => {
    failed?.(id, new Error("Disconnected"));
    return Promise.resolve([]);
  });
  readRow.mockResolvedValueOnce({
    native: true,
    destination: { Local: desktop },
  });
  await view.page.onclick();
  expect(stagePage).toHaveBeenCalledWith(view.db, { desktop }, snapshot);
  expect(view.output.textContent).toContain("Unconfirmed desktop captures:");
  expect(view.retry.hidden).toBe(false);
  expect(view.page.disabled).toBe(true);
  view.target.value = "library:replacement";
  await view.page.onclick();
  expect(stagePage).toHaveBeenCalledOnce();
  const listener = addListener.mock.calls[0]?.[0];
  if (!listener) throw new Error("Permission removal listener missing");
  listener({});
  listener({ permissions: ["tabs"] });
  listener(permission);
  request.mockResolvedValueOnce(false);
  const retry = view.retry.onclick();
  expect(request).toHaveBeenCalledTimes(3);
  await retry;
  expect(view.output.textContent).toContain(`declined for ${desktop}`);
  replay.mockResolvedValueOnce([receipt(id, desktop)]);
  await view.retry.onclick();
  expect(request).toHaveBeenCalledTimes(4);
  expect(view.output.textContent).toBe(desktopReceipt);
  expect(view.retry.hidden).toBe(true);
  expect(view.page.disabled).toBe(false);
});

it("restores pending desktop destinations on startup and retries until the requested receipt exists", async () => {
  const view = fixture();
  replay.mockImplementationOnce((_db, failed) => {
    failed?.(id, new Error("Offline"));
    failed?.("capture:other", new Error("Offline"));
    return Promise.resolve([]);
  });
  readRow
    .mockResolvedValueOnce({ native: true, destination: { Local: desktop } })
    .mockResolvedValueOnce({
      native: true,
      destination: { Local: "library:other" },
    });
  contains.mockResolvedValueOnce(false);
  await import("./popup");
  expect(request).not.toHaveBeenCalled();
  expect(view.output.textContent).toMatch(
    /capture:current in library:desktop, capture:other in library:other/,
  );
  await view.retry.onclick();
  expect(request).toHaveBeenCalledOnce();
  expect(view.output.textContent).toContain("has no confirmed receipt");
  expect(view.retry.hidden).toBe(false);
  replay.mockResolvedValueOnce([receipt(id, desktop)]);
  await view.retry.onclick();
  expect(request).toHaveBeenCalledOnce();
  expect(view.output.textContent).toBe(desktopReceipt);
});
