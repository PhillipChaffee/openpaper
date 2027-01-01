import {
  forceCloseDatabase,
  IDBFactory,
  IDBDatabase as Database,
} from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { savedReader } from "./saved-page-view-fixture";
import type { readSavedPage } from "./saved-page-store";

const { read, initialize } = vi.hoisted(() => ({
  read: vi.fn<typeof readSavedPage>(),
  initialize: vi.fn<() => Promise<void>>(),
}));
vi.mock("./web", () => ({ initializeStore: initialize }));
vi.mock("./saved-page-store", () => ({ readSavedPage: read }));

const name = "openpaper-extension";
const capture = "capture:12345678-abcd-4321-abcd-123456789abc";
const base = "chrome-extension://local/saved-page.html";
const copy = {
  title: "A private title",
  url: "https://example.test/",
  text: "Book",
  selection: { start: 0, end: 1 },
};

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  initialize.mockResolvedValue();
  read.mockResolvedValue(copy);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("location", new URL(base + "#" + capture));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Simulate a reader opened after the extension popup has closed.
 * @param exists - Whether the library already exists.
 * @returns Display controls and a connection close observer.
 */
async function launch(exists = true) {
  if (exists)
    await new Promise<void>((resolve) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
    });
  const { doc, ui } = savedReader();
  vi.stubGlobal("document", doc);
  const close = vi.spyOn(Database.prototype, "close");
  await import("./saved-page");
  return { ui, close };
}

const navigate = (id: string) => {
  location.hash = id;
  window.dispatchEvent(new Event("hashchange"));
};

it("initializes Wasm before reading the exact extension capture and preserves passage navigation", async () => {
  const { ui, close } = await launch();
  expect(initialize).toHaveBeenCalledBefore(read);
  expect(read).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ name }),
    capture,
  );
  expect(close).toHaveBeenCalledOnce();
  expect(ui.text.textContent).toBe(copy.text);
  expect(ui.start.click().preventDefault).toHaveBeenCalledOnce();
  expect(ui.jump.click().preventDefault).toHaveBeenCalledOnce();
  expect(document.title).toBe("Saved copy · Openpaper");
  navigate("saved-title");
  expect(ui.article.hidden).toBe(true);
  expect(ui.text.textContent).toBe("");
  expect(ui.start.onclick).toBeNull();
  expect(read).toHaveBeenCalledOnce();
});

it.each([
  "",
  "#",
  "#" + capture.toUpperCase(),
  "#" + capture + "/more",
  "#" + capture.replace(":", "%3A"),
  "?#" + capture,
  "?secret#" + capture,
])("rejects %s before opening storage", async (suffix) => {
  location.href = base + suffix;
  const open = vi.spyOn(indexedDB, "open");
  const { ui } = await launch(false);
  expect(open).not.toHaveBeenCalled();
  expect(ui.status.textContent).toMatch(/unavailable/i);
});

it("never creates a library when a saved link outlives the extension store", async () => {
  const { ui } = await launch(false);
  expect(await indexedDB.databases()).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  expect(ui.article.hidden).toBe(true);
});

it("does not open storage when Wasm fails", async () => {
  initialize.mockRejectedValueOnce(Error(copy.title));
  const { ui } = await launch(false);
  expect(read).not.toHaveBeenCalled();
  expect(ui.status.textContent).toMatch(/unavailable/i);
  expect(ui.status.textContent).not.toContain(copy.title);
});

it("closes on failed reads without revealing error details", async () => {
  read.mockRejectedValueOnce(Error(copy.text));
  const { ui, close } = await launch();
  expect(ui.status.textContent).toMatch(/unavailable/i);
  expect(ui.status.textContent).not.toContain(copy.text);
  expect(close).toHaveBeenCalledOnce();
});

it("discards an obsolete load even on returning to the same capture and revalidates on history restore", async () => {
  location.href = "moz-extension://local/saved-page.html#" + capture;
  const { ui, close } = await launch();
  let finish!: () => void;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => {
          resolve(copy);
        };
      }),
  );
  const other = "capture:" + crypto.randomUUID();
  navigate(other);
  expect(ui.text.textContent).toBe("");
  await vi.waitFor(() => {
    expect(read).toHaveBeenCalledTimes(2);
  });
  navigate(capture);
  await vi.waitFor(() => {
    expect(read).toHaveBeenCalledTimes(3);
  });
  read.mockResolvedValueOnce(null);
  navigate(other);
  await vi.waitFor(() => {
    expect(close).toHaveBeenCalledTimes(3);
  });
  finish();
  await vi.waitFor(() => {
    expect(close).toHaveBeenCalledTimes(4);
  });
  expect(ui.article.hidden).toBe(true);
  window.dispatchEvent(new Event("pagehide"));
  window.dispatchEvent(
    Object.assign(new Event("pageshow"), { persisted: true }),
  );
  await vi.waitFor(() => {
    expect(ui.text.textContent).toBe(copy.text);
  });
  window.dispatchEvent(new Event("pagehide"));
  expect(ui.text.textContent).toBe("");
});

it("discards an otherwise valid copy if storage is forcibly closed during verification", async () => {
  read.mockImplementationOnce((db) => {
    // The fake API types this parameter as a constructor but closes an instance.
    forceCloseDatabase(db as unknown as typeof Database);
    return Promise.resolve(copy);
  });
  const { ui } = await launch();
  expect(ui.article.hidden).toBe(true);
  expect(ui.status.textContent).toMatch(/unavailable/i);
  expect(ui.text.textContent).toBe("");
});

it("yields to a version change without displaying the obsolete article", async () => {
  read.mockImplementationOnce(async (db) => {
    await new Promise<void>((resolve) => {
      indexedDB.deleteDatabase(db.name).onsuccess = () => {
        resolve();
      };
    });
    return copy;
  });
  const { ui, close } = await launch();
  expect(ui.article.hidden).toBe(true);
  expect(ui.status.textContent).toMatch(/unavailable/i);
  expect(close).toHaveBeenCalledOnce();
});
