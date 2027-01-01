import { beforeEach, expect, it, vi } from "vitest";
import {
  tabEvents,
  executeScript,
  fixture,
  query,
  receipt,
  replay,
} from "./popup-test-fixture";
import type { readSavedPassage } from "./saved-page-store";

const { read, active } = vi.hoisted(() => ({
  read: vi.fn<typeof readSavedPassage>(),
  active: vi.fn<() => boolean>(),
}));
vi.mock("./saved-page-library", () => ({
  withSavedLibrary: (
    work: (db: IDBDatabase, live: () => boolean) => Promise<unknown>,
  ) => work({} as IDBDatabase, active).catch(() => null),
}));
vi.mock("./saved-page-store", () => ({
  savedPageSummary: () =>
    Promise.resolve({ label: "Article", hasPassage: true }),
  readSavedPassage: read,
}));
const source = "https://example.org/article";
const tab = {
  windowId: 1,
  id: 42,
  incognito: false,
  url: source + "?current#here",
};
const target = {
  url: source,
  blob: "a".repeat(64),
  length: 10,
  start: 1,
  end: 9,
};
const documentId = "current-document";
const identity = { timeOrigin: 119, entryId: "current-entry" };
const probe = { documentId, result: identity };
const proof = {
  ...identity,
  addressHash:
    "cbeffab846a19c0b938768bc93e48977ccc495c21d692fa69d6f424b7176f46f",
};
const disabledState = "aria-disabled";
const selected = "Passage selected on this page.";
const permissionError = "permission error";
const refused =
  "Couldn’t select this passage. Open the original article or read the saved copy above.";

beforeEach(() => {
  active.mockReturnValue(true);
  read.mockImplementation(async (_db, _receipt, current) =>
    !current || (await current()) ? target : null,
  );
  query.mockResolvedValue([tab]);
  executeScript.mockImplementation(({ args }) =>
    Promise.resolve([args ? { documentId, result: true } : probe]),
  );
});

/** Expand the local receipt disclosure after replay.
 * @returns Controls created by the expanded rows.
 */
async function history() {
  const view = fixture();
  replay.mockResolvedValueOnce([receipt(), receipt()]);
  await import("./popup");
  const details = view["#receipt-details"];
  details.open = true;
  details.ontoggle();
  const row = view.receipts.entries[0];
  if (!row) throw Error("Receipt row missing");
  await vi.waitFor(() => {
    expect(row.entries.length).toBeGreaterThan(2);
  });
  const [, , note, button, status] = row.entries;
  if (!button || !note || !status) throw Error("Selection controls missing");
  return { details, button, note, status, view };
}

it.each([undefined, "", "tsp"])(
  "discloses the selection before use, keeps its saved link, and sends only the verified target on a click (%j)",
  async (joins) => {
    const passage = joins === undefined ? target : { ...target, joins };
    const { button, note, status, view } = await history();
    expect(view.receipts.entries[0]?.entries[0]?.href).toContain(
      "saved-page.html#",
    );
    expect(button.textContent).toBe("Select on this page");
    expect(note.textContent).toBe("This site can see your selection.");
    expect(note.id).toBeTruthy();
    expect(button.attributes.get("aria-describedby")).toBe(note.id);
    expect(view.receipts.entries[1]?.entries[2]?.id).not.toBe(note.id);
    expect(status.tag).toBe("output");
    expect(query).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(executeScript).not.toHaveBeenCalled();
    const verified = { ...passage, title: "Private saved title" };
    read.mockResolvedValueOnce(verified);
    await button.onclick();
    expect(query).toHaveBeenCalledWith({ active: true, currentWindow: true });
    expect(executeScript).toHaveBeenCalledTimes(2);
    expect(executeScript).toHaveBeenNthCalledWith(1, {
      target: { tabId: tab.id },
      func: executeScript.mock.calls[0]?.[0].func,
    });
    expect(executeScript.mock.calls[1]?.[0]).toStrictEqual({
      target: { tabId: tab.id, documentIds: [documentId] },
      func: (await import("./extension-passage")).selectSavedPassage,
      args: [passage, proof],
    });
    expect(status.textContent).toBe(selected);
  },
);

it.each(
  [
    [],
    [{ ...tab, incognito: true }],
    [{ id: tab.id, incognito: false }],
    [{ url: source, incognito: false }],
    [{ ...tab, url: "about:blank" }],
    [{ ...tab, url: "https://u@example.org/article" }],
    [{ ...tab, url: source + "/other" }],
  ].map((tabs) => ({ tabs })),
)("refuses unavailable or mismatched sources", async ({ tabs }) => {
  const { button, status } = await history();
  query.mockResolvedValue(tabs);
  await button.onclick();
  expect(executeScript).not.toHaveBeenCalled();
  expect(status.textContent).toBe(refused);
});

it("rejects a changed tab or URL after verification", async () => {
  const { button, status } = await history();
  for (const changed of [
    { ...tab, id: 43 },
    { ...tab, url: source + "?drift" },
  ]) {
    query.mockResolvedValueOnce([tab]).mockResolvedValueOnce([changed]);
    await button.onclick();
    expect(status.textContent).toBe(refused);
  }
  expect(executeScript).not.toHaveBeenCalled();
});

it("recovers after a missing passage, denied access, and a false adapter result", async () => {
  const { button, status } = await history();
  read.mockResolvedValueOnce(null);
  executeScript
    .mockRejectedValueOnce(Error("private detail"))
    .mockResolvedValueOnce([probe])
    .mockResolvedValueOnce([{ result: false }]);
  for (const result of [refused, refused, refused, selected]) {
    await button.onclick();
    expect(status.textContent).toBe(result);
  }
});

it.each(["collapse", "replacement", "closed", "detached", "library"])(
  "discards pending selection work after %s",
  async (reason) => {
    const { button, details, status, view } = await history();
    let release!: (value: typeof target) => void;
    read.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const selecting = button.onclick();
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledOnce();
    });
    const other = view.receipts.entries[1]?.entries.find(
      (node) => node.tag === "button",
    );
    if (!other) throw Error("Missing second action");
    expect(button.disabled).toBe(false);
    expect(button.attributes.get(disabledState)).toBe("true");
    expect(other.attributes.get(disabledState)).toBe("true");
    await other.onclick();
    await button.onclick();
    if (reason === "collapse") {
      details.open = false;
      details.ontoggle();
    }
    if (reason === "replacement") {
      (await import("./popup-saved-page")).renderReceipts([]);
    }
    const row = view.receipts.entries[0];
    if (reason === "detached" && row) row.isConnected = false;
    if (reason === "closed") vi.stubGlobal("closed", true);
    if (reason === "library") active.mockReturnValue(false);
    release(target);
    await selecting;

    expect(executeScript).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
    expect(status.textContent).toBe(reason === "library" ? refused : "");
  },
);

it("withholds success if the active tab changes before the adapter returns", async () => {
  const { button, status } = await history();
  executeScript.mockResolvedValueOnce([probe]).mockImplementationOnce(() => {
    query.mockResolvedValue([{ ...tab, id: tab.id + 1 }]);
    return Promise.resolve([{ result: true }]);
  });
  await button.onclick();
  expect(executeScript).toHaveBeenCalledTimes(2);
  expect(status.textContent).toBe(refused);
});

it("keeps replacement rows unavailable until the previous tab query settles", async () => {
  const { button, view } = await history();
  let resume!: (value: (typeof tab)[]) => void;
  query.mockResolvedValueOnce([tab]).mockReturnValueOnce(
    new Promise((resolve) => {
      resume = resolve;
    }),
  );
  const selecting = button.onclick();
  await vi.waitFor(() => {
    expect(query).toHaveBeenCalledTimes(2);
  });
  (await import("./popup-saved-page")).renderReceipts([receipt()]);
  await vi.waitFor(() => {
    expect(
      view.receipts.entries[0]?.entries.some((node) => node.tag === "button"),
    ).toBe(true);
  });
  const fresh = view.receipts.entries[0]?.entries.find(
    (node) => node.tag === "button",
  );
  if (!fresh) throw Error("Missing replacement action");
  expect(fresh.attributes.get(disabledState)).toBe("true");
  await fresh.onclick();
  resume([tab]);
  await selecting;
  expect(executeScript).not.toHaveBeenCalled();
  expect(fresh.attributes.get(disabledState)).toBe("false");
  await fresh.onclick();
  expect(executeScript).toHaveBeenCalledTimes(2);
});

it.each([
  "switch back",
  "address back",
  "removed",
  "reload",
  "unrelated",
  permissionError,
])("tracks %s during the final publication snapshot", async (reason) => {
  const { button, status } = await history();
  let resume!: () => void;
  const snapshot = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const started = vi.fn();
  read.mockImplementationOnce(async (_db, _receipt, current) => {
    if (!current || !(await current())) return null;
    started();
    await snapshot;
    return target;
  });
  const selecting = button.onclick();
  await vi.waitFor(() => {
    expect(started).toHaveBeenCalledOnce();
  });
  expect(tabEvents.onActivated.listeners.size).toBe(1);
  if (reason === "switch back") {
    tabEvents.onActivated.emit({ windowId: 1, tabId: 43 });
    tabEvents.onActivated.emit({ windowId: 1, tabId: 42 });
  }
  if (reason === "address back") {
    tabEvents.onUpdated.emit(tab.id, { url: source + "?changed" });
    tabEvents.onUpdated.emit(tab.id, { url: tab.url });
  }
  if (reason === "reload")
    tabEvents.onUpdated.emit(tab.id, { status: "loading" });
  if (reason === "removed") tabEvents.onRemoved.emit(tab.id);
  if (reason === permissionError)
    executeScript.mockRejectedValueOnce(Error("Denied"));
  tabEvents.onActivated.emit({ windowId: 2, tabId: 7 });
  tabEvents.onUpdated.emit(7, { status: "loading" });
  tabEvents.onRemoved.emit(7);
  resume();
  await selecting;
  expect(executeScript).toHaveBeenCalledTimes(
    reason === "unrelated" ? 2 : Number(reason === permissionError),
  );
  expect(status.textContent).toBe(reason === "unrelated" ? selected : refused);
  for (const event of Object.values(tabEvents))
    expect(event.listeners.size).toBe(0);
});

it("observes changes before the first tab lookup returns and releases listeners after query denial", async () => {
  const { button, status } = await history();
  query.mockImplementationOnce(() => {
    tabEvents.onUpdated.emit(tab.id, { status: "loading" });
    return Promise.resolve([tab]);
  });
  await button.onclick();
  expect(read).not.toHaveBeenCalled();
  query.mockRejectedValueOnce(Error("Access denied"));
  await button.onclick();
  expect(status.textContent).toBe(refused);
  for (const event of Object.values(tabEvents))
    expect(event.listeners.size).toBe(0);
  await button.onclick();
  expect(executeScript).toHaveBeenCalledTimes(2);
});
