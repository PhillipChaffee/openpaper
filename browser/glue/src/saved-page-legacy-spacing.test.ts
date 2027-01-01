import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import initializeStore, {
  CapturePlan,
} from "../../../target/browser-store/openpaper_browser";
import { resumePages, stagePage, type Draft } from "./extension-capture";
import type { Wire } from "./generated/wire";
import {
  readSavedPage,
  readSavedPassage,
  savedPageLabel,
  savedPageSummary,
} from "./saved-page-store";
import { showSavedPage } from "./saved-page-view";
import { savedReader } from "./saved-page-view-fixture";
import { commitRows, openStore, readRow } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const library = "library:11111111-1111-4111-8111-111111111111";
const scope = ["library", library];
const url = "https://example.test/story";
const title = "The lantern";
const pending = "pending";
const part = 524288;
let db: IDBDatabase;

beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
  await commitRows(db, ["extension-configuration"], {
    expected: 0,
    rows: [["library", library]],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

const publish = async (
  text: string,
  selection: Wire["CaptureEnvelopeV1"]["selections"][number],
) => {
  const capture = await stagePage(db, library, {
    url,
    title,
    text,
    selections: [selection],
  });
  const outbox = ["extension-outbox", capture];
  const draft = (await readRow(db, outbox, pending)) as Draft;
  await resumePages(db);
  const ack = await readRow(db, outbox, pending);
  if (!(ack instanceof Uint8Array)) throw Error("Writer did not commit");
  const receipt = (
    JSON.parse(new TextDecoder().decode(ack)) as {
      payload: { Receipt: Parameters<typeof savedPageLabel>[1] };
    }
  ).payload.Receipt;
  return { capture, outbox, draft, receipt, ack };
};

const select = (prefix: string, quote: string) => ({
  quote,
  range: [
    String(Array.from(prefix).length),
    String(Array.from(prefix + quote).length),
  ] as [string, string],
});

const expectArticle = (page: Awaited<ReturnType<typeof readSavedPage>>) => {
  const { doc, ui } = savedReader();
  showSavedPage(doc, page);
  expect(ui.article.hidden).toBe(false);
  expect(ui.title.textContent).toBe(title);
  expect(ui.source.textContent).toBe("example.test");
  expect(ui.text.nodes).toEqual([page?.text]);
  expect(ui.jump.hidden).toBe(true);
};

it.each(["   ", "\u0085\u2003\t\r\n"])(
  "opens the original blank quote %j as a literal, unmarked article",
  async (quote) => {
    const prefix = "The lantern 🌕";
    const text = prefix + quote + "beside the boat.";
    const { capture, outbox, draft, receipt, ack } = await publish(
      text,
      select(prefix, quote),
    );
    const key = "capture/" + capture;
    const intake = await readRow(db, scope, key);
    expect(intake).toMatchObject({ begin: draft.begin, receipt: ack });
    const transactions = vi.spyOn(db, "transaction");
    expect(await savedPageLabel(db, receipt)).toBe(title);
    expect(await savedPageSummary(db, receipt)).toEqual({
      label: title,
      hasPassage: false,
    });
    expect(await readSavedPassage(db, receipt)).toBeNull();
    const page = await readSavedPage(db, capture);
    expect(page).toEqual({ title, url, text, selection: null });
    expectArticle(page);
    expect(await readRow(db, outbox, pending)).toEqual(ack);
    expect(await readRow(db, scope, key)).toEqual(intake);
    expect(
      transactions.mock.calls.every(([, mode]) => mode !== "readwrite"),
    ).toBe(true);
  },
);

it("opens the first part of an unmarked multipart article and preserves every source character", async () => {
  const prefix = "x".repeat(part) + "🌕";
  const quote = "\u0085   \u2003";
  const text = prefix + quote + "y".repeat(part);
  const { capture, receipt } = await publish(text, select(prefix, quote));
  expect(await savedPageLabel(db, receipt)).toBe(title);
  const page = await readSavedPage(db, capture);
  if (!page?.parts) throw Error("Expected a verified multipart page");
  const { parts } = page;
  expect(parts.index).toBe(0);
  expect(parts.passage).toBeNull();
  expectArticle(page);
  const pages = await Promise.all(
    Array.from({ length: parts.count }, (_, i) => parts.open(i)),
  );
  expect(pages.map((p) => p.text).join("")).toBe(text);
  expect(pages.map((p) => p.selection)).toEqual(pages.map(() => null));
  expect(pages.every((p) => p.parts?.passage === null)).toBe(true);
});

it("returns only the original range and byte identity for the second emoji passage", async () => {
  const prefix = "\ufeff🌕A\n";
  const quote = "🌕A";
  const { receipt } = await publish(prefix + quote, select(prefix, quote));
  const read = vi.spyOn(IDBObjectStore.prototype, "getAll");
  expect(await savedPageSummary(db, receipt)).toEqual({
    label: title,
    hasPassage: true,
  });
  expect(read.mock.calls.flat().flat()).not.toContainEqual(
    expect.stringMatching(/^blob\//u),
  );
  expect(await readSavedPassage(db, receipt)).toEqual({
    url,
    blob: "d9e2d869d35996e7688d8e6f9cea2ec44018acdfa584960a9b5d2d70061a6bac",
    length: 14,
    start: 5,
    end: 8,
  });
});

it.each([
  { item: "item:33333333-3333-4333-8333-333333333333" },
  { capture: "capture:" + crypto.randomUUID() },
  { payload_hash: "0".repeat(64) },
  { destination: { Local: "library:22222222-2222-4222-8222-222222222222" } },
  { destination: { Local: library, Connected: {} } },
  { version: "v2" },
])(
  "declines a forged passage receipt %j before reading bytes",
  async (change) => {
    const { receipt } = await publish("a b", select("a ", "b"));
    const forged = { ...receipt, ...change };
    const bytes = vi.spyOn(Blob.prototype, "arrayBuffer");
    expect(await savedPageSummary(db, forged)).toBeNull();
    expect(await readSavedPassage(db, forged)).toBeNull();
    expect(bytes).not.toHaveBeenCalled();
  },
);

it.each(["\ufeff", " \ufeff ", " a "])(
  "keeps a visible exact selection %j",
  async (quote) => {
    const prefix = "🌕lantern";
    const text = prefix + quote + "boat";
    const { capture } = await publish(text, select(prefix, quote));
    expect(await readSavedPage(db, capture)).toEqual({
      title,
      url,
      text,
      selection: { start: prefix.length, end: prefix.length + quote.length },
    });
  },
);

it.each([
  { quote: "   ", range: ["0", "3"] },
  { quote: "\t  ", range: ["1", "4"] },
  { quote: "", range: ["1", "1"] },
] satisfies Wire["CaptureEnvelopeV1"]["selections"])(
  "rejects a blank quote whose claimed range or text is invalid: %j",
  async (selection) => {
    const { capture } = await publish("a   b", selection);
    expect(await readSavedPage(db, capture)).toBeNull();
  },
);

it("withholds a target when the recorded nonblank quote differs at the claimed range", async () => {
  const { receipt } = await publish("a b", select("a ", "a"));
  expect(await savedPageSummary(db, receipt)).toEqual({
    label: title,
    hasPassage: true,
  });
  expect(await readSavedPassage(db, receipt)).toBeNull();
});

it("rejects an unexpected missing nonblank selection, even if its metadata shape is otherwise valid", async () => {
  const { capture } = await publish("a b", select("a ", "b"));
  vi.spyOn(CapturePlan.prototype, "local_page_details").mockReturnValueOnce(
    JSON.stringify({ title, url, selection: null }),
  );
  expect(await readSavedPage(db, capture)).toBeNull();
});

it.each(["   ", "\u0085  "])(
  "rejects a forged multipart quote %j against its exact scalar range",
  async (quote) => {
    const prefix = "x".repeat(part) + "🌕";
    const text = prefix + " yy" + "b".repeat(part);
    const { capture } = await publish(text, select(prefix, quote));
    expect(await readSavedPage(db, capture)).toBeNull();
  },
);

it("keeps a multipart selection containing a literal BOM", async () => {
  const prefix = "x".repeat(part) + "🌕";
  const quote = " \ufeff ";
  const text = prefix + quote + "y".repeat(part);
  const { capture } = await publish(text, select(prefix, quote));
  const page = await readSavedPage(db, capture);
  if (!page?.parts || !page.selection)
    throw Error("Expected a selected multipart page");
  expect(page.parts.passage).toBe(page.parts.index);
  expect(page.text.slice(page.selection.start, page.selection.end)).toBe(quote);
});

it("rejects a nonnull selection returned for an exact legacy blank quote", async () => {
  const { capture } = await publish("a   b", select("a", "   "));
  vi.spyOn(CapturePlan.prototype, "local_page_details").mockReturnValueOnce(
    JSON.stringify({ title, url, selection: { start: 1, end: 4 } }),
  );
  expect(await readSavedPage(db, capture)).toBeNull();
});

it("rejects a receipt replaced while the active tab is being rechecked", async () => {
  const saved = await publish("A lantern", select("A ", "lantern"));
  let resume!: (value: boolean) => void;
  const gate = new Promise<boolean>((resolve) => {
    resume = resolve;
  });
  const current = vi.fn(() => gate);
  const reading = readSavedPassage(db, saved.receipt, current);
  await vi.waitFor(() => {
    expect(current).toHaveBeenCalledOnce();
  });
  await commitRows(db, saved.outbox, {
    expected: 2,
    rows: [[pending, new Uint8Array([...saved.ack, 32])]],
  });
  resume(true);
  expect(await reading).toBeNull();
});
