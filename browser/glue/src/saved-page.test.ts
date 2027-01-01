import {
  forceCloseDatabase,
  IDBFactory,
  IDBDatabase as Database,
} from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { savedReader } from "./saved-page-view-fixture";
import type { Page } from "./saved-page-parts";
import type { NoteAccess } from "./saved-note-dialog";
import type { readSavedCopy } from "./saved-page-store";

const { read, initialize } = vi.hoisted(() => ({
  read: vi.fn<typeof readSavedCopy>(),
  initialize: vi.fn<() => Promise<void>>(),
}));
vi.mock("./web", () => ({ initializeStore: initialize }));
vi.mock("./saved-page-store", () => ({
  readSavedCopy: read,
}));

const entryId = "saved-note";
const draftId = "saved-note-draft";
const name = "openpaper-extension";
const capture = "capture:12345678-abcd-4321-abcd-123456789abc";
const base = "chrome-extension://local/saved-page.html";
const note = vi.fn<NoteAccess>();
const copy = {
  title: "A private title",
  url: "https://example.test/",
  text: "Book",
  selection: { start: 0, end: 1 },
};

const saved = { page: copy, note };

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  initialize.mockResolvedValue();
  read.mockResolvedValue(saved);
  note.mockResolvedValue({ ok: true, revision: 1, note: "Local note" });
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("location", new URL(base + "#" + capture));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const noteControl = () =>
  Object.assign(new EventTarget(), {
    value: "",
    open: false,
    hidden: true,
    focus: vi.fn(),
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
  });

/** Simulate a reader opened after the extension popup has closed.
 * @param exists - Whether the library already exists.
 * @param missing - An optional note control absent from the document.
 * @returns Display controls and a connection close observer.
 */
async function launch(exists = true, missing = "") {
  if (exists)
    await new Promise<void>((resolve) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
    });
  const { doc, ui } = savedReader();
  const controls = new Map<string, ReturnType<typeof noteControl>>();
  const lookup = doc.getElementById.bind(doc);
  vi.spyOn(doc, "getElementById").mockImplementation((id) => {
    if (!id.startsWith(entryId) || id === missing) return lookup(id);
    let control = controls.get(id);
    if (!control) {
      control = noteControl();
      controls.set(id, control);
    }
    return control as unknown as HTMLElement;
  });
  vi.stubGlobal("document", doc);
  const close = vi.spyOn(Database.prototype, "close");
  await import("./saved-page");
  return { ui, close, controls };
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
          resolve(saved);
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
    return Promise.resolve(saved);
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
    return saved;
  });
  const { ui, close } = await launch();
  expect(ui.article.hidden).toBe(true);
  expect(ui.status.textContent).toMatch(/unavailable/i);
  expect(close).toHaveBeenCalledOnce();
});

it("opens the editor on demand and clears its private fields before navigation", async () => {
  const { controls } = await launch();
  const entry = controls.get(entryId);
  expect(entry?.hidden).toBe(false);
  expect(note).not.toHaveBeenCalled();
  entry?.dispatchEvent(new Event("click"));
  const draft = controls.get(draftId);
  await vi.waitFor(() => {
    expect(draft?.value).toBe("Local note");
  });
  expect(note).toHaveBeenCalledTimes(1);
  navigate("unavailable");
  expect(entry?.hidden).toBe(true);
  expect(draft?.value).toBe("");
  expect(controls.get("saved-note-dialog")?.open).toBe(false);
});

it("keeps a verified copy readable with incomplete optional note controls", async () => {
  const { ui } = await launch(true, draftId);
  expect(ui.article.hidden).toBe(false);
  expect(ui.text.textContent).toBe(copy.text);
  expect(ui.jump.click().preventDefault).toHaveBeenCalledOnce();
  expect(note).not.toHaveBeenCalled();
});

it("offers the note only while its verified part is displayed", async () => {
  const open = vi.fn<(index: number) => Promise<Page>>();
  const parts = { index: 1, count: 2, passage: 1, open };
  const selected = { ...copy, parts };
  const first = {
    ...copy,
    text: "First part",
    selection: null,
    parts: { ...parts, index: 0 },
  };
  read.mockResolvedValueOnce({ page: selected, note });
  open
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(selected)
    .mockRejectedValueOnce(Error("unavailable"));
  const { ui, controls } = await launch();
  const entry = controls.get(entryId);
  expect(entry?.hidden).toBe(false);
  ui.previous.click();
  await vi.waitFor(() => {
    expect(ui.text.textContent).toBe(first.text);
  });
  expect(entry?.hidden).toBe(true);
  ui.jump.click();
  await vi.waitFor(() => {
    expect(entry?.hidden).toBe(false);
  });
  entry?.dispatchEvent(new Event("click"));
  expect(note).toHaveBeenCalledTimes(1);
  ui.previous.click();
  expect(entry?.hidden).toBe(true);
  expect(controls.get("saved-note-dialog")?.open).toBe(false);
  await vi.waitFor(() => {
    expect(ui.article.hidden).toBe(true);
  });
  expect(entry?.hidden).toBe(true);
  expect(controls.get(draftId)?.value).toBe("");
});

it("keeps the editor closed on a copy without a verified selection", async () => {
  read.mockResolvedValueOnce({
    page: { ...copy, selection: null },
    note: null,
  });
  const { ui, controls } = await launch();
  expect(ui.article.hidden).toBe(false);
  expect(controls.get(entryId)?.hidden).not.toBe(false);
  expect(note).not.toHaveBeenCalled();
});

it("does not open storage after a pagehide during initialization", async () => {
  let initialized!: () => void;
  initialize.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        initialized = resolve;
      }),
  );
  const loading = launch();
  await vi.waitFor(() => {
    expect(initialize).toHaveBeenCalledOnce();
  });
  window.dispatchEvent(new Event("pagehide"));
  initialized();
  const { ui } = await loading;
  expect(ui.article.hidden).toBe(true);
  expect(read).not.toHaveBeenCalled();
});
