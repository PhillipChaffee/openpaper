import { IDBFactory, IDBDatabase as Database } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fixture,
  library,
  desktop,
  replay,
  request,
  stagePage,
  executeScript,
  snapshot,
} from "./popup-test-fixture";
import { readerPopupFixture, readerExample } from "./reader-popup-test-fixture";
import type { savedPageSummary, savedPageLabel } from "./saved-page-store";

const { label, summary } = vi.hoisted(() => ({
  label: vi.fn<typeof savedPageLabel>(),
  summary: vi.fn<typeof savedPageSummary>(),
}));
vi.mock("./saved-page-store", () => ({
  savedPageLabel: label,
  savedPageSummary: summary,
}));

const capture = "capture:" + crypto.randomUUID();
const title = "א <b>Literal</b>";
const receipt = {
  version: "v1",
  capture,
  item: "item:" + crypto.randomUUID(),
  destination: { Local: library },
  payload_hash: "0".repeat(64),
};
const encode = (value = receipt) =>
  new TextEncoder().encode(
    JSON.stringify({ version: "v1", payload: { Receipt: value } }),
  );
const expectedLink = {
  tag: "a",
  href: "./saved-page.html#" + capture,
  target: "_blank",
  rel: "noopener noreferrer",
};
const primary = "#read-saved-page";
const details = "#receipt-details";
const closed = { hidden: true, href: "" };
const success = "Saved in extension library.";

beforeEach(() => {
  stagePage.mockResolvedValue(capture);
  label.mockResolvedValue(title);
});
afterEach(() => {
  vi.restoreAllMocks();
});

it("offers the verified local result while its connection is open and clears before asking for a grant", async () => {
  const view = fixture();
  await import("./popup");
  expect(view[primary]).toMatchObject(closed);
  view.close.mockClear();
  replay.mockResolvedValueOnce([encode()]);
  await view.page.onclick();
  expect(label).toHaveBeenCalledExactlyOnceWith(view.db, receipt);
  expect(label).toHaveBeenCalledBefore(view.close);
  expect(view[primary]).toMatchObject({ ...expectedLink, hidden: false });
  expect(view.output.textContent).toBe(success);
  view.target.value = desktop;
  request.mockResolvedValueOnce(false);
  const denied = view.page.onclick();
  expect(view[primary]).toMatchObject(closed);
  await denied;
  expect(view.output.textContent).toContain("declined");
  replay.mockResolvedValueOnce([
    encode({ ...receipt, destination: { Local: desktop } }),
  ]);
  await view.page.onclick();
  expect(view[primary]).toMatchObject(closed);
  expect(label).toHaveBeenCalledOnce();
});

it("keeps recovery independent of optional verification and never shows a stale action", async () => {
  const view = fixture();
  await import("./popup");
  replay.mockResolvedValue([encode()]);
  await view.page.onclick();
  executeScript.mockRejectedValueOnce(Error("Denied"));
  await view.page.onclick();
  expect(view[primary]).toMatchObject(closed);
  label.mockResolvedValueOnce(null);
  await view.page.onclick();
  expect(view.output.textContent).toBe(success);
  expect(view[primary]).toMatchObject(closed);
  replay.mockRejectedValueOnce(Error("Interrupted"));
  await view.page.onclick();
  expect(view.retry.hidden).toBe(false);
  const retry = view.retry.onclick();
  expect(view[primary]).toMatchObject(closed);
  await retry;
  expect(view[primary]).toMatchObject({ ...expectedLink, hidden: false });
});

it("does not advertise a URL-only save or an attached page", async () => {
  const view = fixture();
  await import("./popup");
  replay.mockResolvedValue([encode()]);
  label.mockResolvedValue(null);
  view.form.onsubmit({ preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(view.output.scrollIntoView).toHaveBeenCalledOnce();
  });
  expect(view[primary]).toMatchObject(closed);
  view.picker.files = [new File(["sample"], "article.txt")];
  await view.page.onclick();
  expect(view[primary]).toMatchObject(closed);
  expect(view.output.textContent).toBe(success);
});

/** Open history after startup replay using storage independent of the closed popup connection.
 * @returns Popup controls and history connection observer.
 */
async function historyFixture() {
  vi.stubGlobal("indexedDB", new IDBFactory());
  await new Promise<void>((resolve) => {
    const opening = indexedDB.open("openpaper-extension");
    opening.onsuccess = () => {
      opening.result.close();
      resolve();
    };
  });
  const close = vi.spyOn(Database.prototype, "close");
  const view = fixture();
  replay.mockResolvedValueOnce([
    encode(),
    encode({ ...receipt, capture: "capture:" + crypto.randomUUID() }),
  ]);
  await import("./popup");
  const toggle = (open: boolean) => {
    view[details].open = open;
    view[details].ontoggle();
  };
  return { view, toggle, close };
}

it("loads only expanded history, isolates a literal title, preserves both IDs and drops unavailable links on reopen", async () => {
  const { view, toggle, close } = await historyFixture();
  expect(summary).not.toHaveBeenCalled();
  expect(view[primary]).toMatchObject(closed);
  summary
    .mockResolvedValueOnce({ label: title, hasPassage: false })
    .mockResolvedValue(null);
  toggle(true);
  await vi.waitFor(() => {
    expect(close).toHaveBeenCalledOnce();
  });
  expect(summary).toHaveBeenNthCalledWith(
    1,
    expect.not.objectContaining({ close: view.close }),
    receipt,
  );
  const id = {
    tag: "span",
    className: "receipt-id",
    textContent: receipt.item + " · " + library,
  };
  expect(view.receipts.entries).toMatchObject([
    {
      tag: "li",
      entries: [{ ...expectedLink, dir: "auto", textContent: title }, id],
    },
    { tag: "li", entries: [id] },
  ]);
  toggle(false);
  toggle(true);
  await vi.waitFor(() => {
    expect(close).toHaveBeenCalledTimes(2);
  });
  expect(view.receipts.entries[0]?.entries).toMatchObject([id]);
});

it("serializes history lookups and discards stale results without delaying a new capture", async () => {
  const { view, toggle, close } = await historyFixture();
  let release!: () => void;
  summary.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => {
          resolve({ label: title, hasPassage: false });
        };
      }),
  );
  toggle(true);
  await vi.waitFor(() => {
    expect(summary).toHaveBeenCalledOnce();
  });
  const old = view.receipts.entries[0];
  replay.mockResolvedValueOnce([encode()]);
  await view.page.onclick();
  expect(view[primary]).toMatchObject({ ...expectedLink, hidden: false });
  expect(summary).toHaveBeenCalledOnce();
  summary.mockResolvedValueOnce({ label: "example.test", hasPassage: false });
  release();
  await vi.waitFor(() => {
    expect(close).toHaveBeenCalledTimes(2);
  });
  expect(old?.entries).toHaveLength(1);
  expect(view.receipts.entries[0]?.entries[0]).toMatchObject({
    ...expectedLink,
    textContent: "example.test",
  });
});

it("discards a title resolved after a version change and stops reading the retired library", async () => {
  const { view, toggle, close } = await historyFixture();
  const deleted = vi.fn();
  summary.mockImplementationOnce(async (db) => {
    await new Promise<void>((resolve) => {
      indexedDB.deleteDatabase(db.name).onsuccess = () => {
        deleted();
        resolve();
      };
    });
    return { label: title, hasPassage: false };
  });
  toggle(true);
  await vi.waitFor(() => {
    expect(deleted).toHaveBeenCalledOnce();
  });
  expect(summary).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(view.receipts.entries[0]?.entries).toHaveLength(1);
  expect(view.receipts.entries[0]?.entries[0]?.className).toBe("receipt-id");
});

vi.mock("./reader-popup-state", () => ({
  readPopupState: () =>
    Promise.resolve({
      link: readerExample.link,
      generation: 1,
      queueGeneration: 0,
      filingAvailable: true,
    }),
}));

it.each(["complete", "collection", "verification"])(
  "keeps the local action hidden after a reader gesture during %s",
  async (phase) => {
    vi.stubGlobal("location", { protocol: "moz-extension:" });
    vi.stubGlobal("navigator", {
      locks: { request: (_: string, work: () => Promise<void>) => work() },
    });
    const reader = readerPopupFixture(() => Promise.resolve(snapshot));
    const view = fixture(reader.panel);
    await import("./popup");
    await vi.waitFor(() => {
      expect(reader.send.disabled).toBe(false);
    });
    replay.mockResolvedValue([encode()]);
    let resume = () => {};
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    executeScript.mockImplementationOnce(async () => {
      if (phase === "collection") await gate;
      return [{ result: snapshot }];
    });
    label.mockImplementationOnce(async () => {
      if (phase === "verification") await gate;
      return title;
    });
    const saving = view.page.onclick();
    const checkpoint = phase === "collection" ? executeScript : label;
    if (phase === "complete") await saving;
    else await vi.waitUntil(() => checkpoint.mock.calls.length > 0);
    expect(view[primary].hidden).toBe(phase !== "complete");
    request.mockResolvedValueOnce(false);
    const denied = reader.send.onclick();
    const duringPrompt = {
      hidden: view[primary].hidden,
      href: view[primary].href,
    };
    resume();
    await Promise.all([saving, denied]);
    expect(duringPrompt).toEqual(closed);
    expect(view[primary]).toMatchObject(closed);
    expect(view.output.textContent).toBe(success);
    expect(reader.message.textContent).toContain(
      "Firefox data sharing permission",
    );
    await view.page.onclick();
    expect(view[primary]).toMatchObject({ ...expectedLink, hidden: false });
  },
);
