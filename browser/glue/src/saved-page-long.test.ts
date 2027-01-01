import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import initializeStore, {
  CapturePlan,
  LocalPageReader,
} from "../../../target/browser-store/openpaper_browser";
import { resumePages, stagePage } from "./extension-capture";
import type { Wire } from "./generated/wire";
import {
  readSavedPage,
  readSavedPassage,
  savedPageLabel,
  savedPageSummary,
} from "./saved-page-store";
import { commitRows, openStore, readRow } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const library = "library:11111111-1111-4111-8111-111111111111";
const url = "https://example.test/story";
const title = "Long story";
const block = 65536;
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
  selections: Wire["CaptureEnvelopeV1"]["selections"] = [],
) => {
  const capture = await stagePage(db, library, {
    url,
    title,
    text,
    selections,
  });
  await resumePages(db);
  const raw = await readRow(db, ["extension-outbox", capture], "pending");
  if (!(raw instanceof Uint8Array)) throw Error("Writer did not commit");
  const frame = JSON.parse(new TextDecoder().decode(raw)) as {
    payload: { Receipt: Parameters<typeof savedPageLabel>[1] };
  };
  return { capture, receipt: frame.payload.Receipt };
};

it("opens the first byte over the small-page limit through the writer, label and reader", async () => {
  const text = "a".repeat(262145);
  const { capture, receipt } = await publish(text);
  const bytes = vi.spyOn(Blob.prototype, "arrayBuffer");
  const update = vi.spyOn(LocalPageReader.prototype, "update");
  const finish = vi.spyOn(LocalPageReader.prototype, "finish");
  const free = vi.spyOn(LocalPageReader.prototype, "free");
  expect(await savedPageLabel(db, receipt)).toBe(title);
  expect(await savedPageSummary(db, receipt)).toEqual({
    label: title,
    hasPassage: false,
  });
  expect(await readSavedPassage(db, receipt)).toBeNull();
  expect(bytes).not.toHaveBeenCalled();
  expect(await readSavedPage(db, capture)).toEqual({
    title,
    url,
    text,
    selection: null,
  });
  expect(update.mock.calls.map(([chunk]) => chunk.length)).toEqual([
    block,
    block,
    block,
    block,
    1,
  ]);
  expect(finish).toHaveBeenCalledOnce();
  expect(free).not.toHaveBeenCalled();
});

const digest = async (text: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

const multipart = async (capture: string) => {
  const page = await readSavedPage(db, capture);
  if (!page?.parts) throw Error("Expected a verified multipart page");
  return { page, parts: page.parts };
};

it("keeps literal BOMs and an exact repeated selection across a natural cut; navigation survives database closure", async () => {
  const quote = "moon".repeat(42);
  const lead = quote.padEnd(block - 1, "x") + "🌕";
  const prefix = lead.padEnd(2 * part - 64, "y");
  const text = prefix + quote + "w".repeat(part) + "\ufeffafter";
  const unselected = await publish(text);
  const natural = await multipart(unselected.capture);
  const first = await natural.parts.open(0);
  const second = await natural.parts.open(1);
  const cut = first.text.length + second.text.length;
  expect(cut).toBeGreaterThan(prefix.length);
  expect(cut).toBeLessThan(prefix.length + quote.length);
  const start = prefix.length - 1;
  const { capture, receipt } = await publish(text, [
    { quote, range: [String(start), String(start + quote.length)] },
  ]);
  const buffers = vi.spyOn(Blob.prototype, "arrayBuffer");
  expect(await savedPageSummary(db, receipt)).toEqual({
    label: title,
    hasPassage: true,
  });
  expect(buffers).not.toHaveBeenCalled();
  expect(await readSavedPassage(db, receipt)).toEqual({
    url,
    blob: await digest(text),
    length: new TextEncoder().encode(text).length,
    start: prefix.length,
    end: prefix.length + quote.length,
  });
  const { page, parts } = await multipart(capture);
  db.close();
  expect(parts.passage).toBe(parts.index);
  expect(parts.index).toBeGreaterThan(0);
  expect(page.text.slice(page.selection?.start, page.selection?.end)).toBe(
    quote,
  );
  const pages = await Promise.all(
    Array.from({ length: parts.count }, (_, i) => parts.open(i)),
  );
  expect(pages.map((p) => p.text).join("")).toBe(text);
  expect(
    pages
      .slice(0, parts.index)
      .map((p) => p.text)
      .join("").length + (page.selection?.start ?? -1),
  ).toBe(prefix.length);
  expect(pages.map((p) => p.selection)).toEqual(
    pages.map((_, i) => (i === parts.passage ? page.selection : null)),
  );
  expect(pages.map((p) => p.parts?.index)).toEqual(pages.map((_, i) => i));
  expect(
    buffers.mock.contexts.every((b) => b instanceof Blob && b.size <= 2 * part),
  ).toBe(true);
  for (const index of [-1, parts.count, 0.5, NaN])
    await expect(parts.open(index)).rejects.toThrow();
});

it("chooses a nearby line ending and preserves the BOM that starts the next part", async () => {
  const line = "k".repeat(part - 41) + "\n";
  const { capture } = await publish(line + "\ufeff" + "z".repeat(part));
  const { page, parts } = await multipart(capture);
  expect(page.text).toBe(line);
  expect(parts.passage).toBeNull();
  expect((await parts.open(1)).text).toBe("\ufeff" + "z".repeat(part));
});

it.each(["b".repeat(part), "b".repeat(block - 2) + "\nxy"])(
  "keeps a CRLF together when its newline starts the next verification block",
  async (tail) => {
    const line = "a".repeat(part - 1) + "\r\n";
    const { capture } = await publish(line + tail);
    const { page, parts } = await multipart(capture);
    expect(page.text.length).toBe(line.length);
    expect(page.text.endsWith("\r\n")).toBe(true);
    expect((await parts.open(1)).text).toBe(tail);
  },
);

it.each(["corrupt", "truncated", "unreadable", "invalid UTF-8"])(
  "withholds all text and releases the verifier on %s final bytes",
  async (problem) => {
    const text = "x".repeat(part + 5);
    const { capture } = await publish(text);
    const free = vi.spyOn(LocalPageReader.prototype, "free");
    const planFree = vi.spyOn(CapturePlan.prototype, "free");
    const finish = vi.spyOn(LocalPageReader.prototype, "finish");
    vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementation(async function (
      this: Blob,
    ) {
      const bytes = await new Response(this.stream()).arrayBuffer();
      if (this.size !== 5) return bytes;
      if (problem === "unreadable") throw Error("Unreadable slice");
      if (problem === "truncated") return bytes.slice(0, 4);
      new Uint8Array(bytes)[4] = problem === "corrupt" ? 121 : 255;
      return bytes;
    });
    expect(await readSavedPage(db, capture)).toBeNull();
    expect(planFree).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledTimes(problem === "corrupt" ? 1 : 0);
    expect(free).toHaveBeenCalledTimes(problem === "corrupt" ? 0 : 1);
  },
);

it.each(["page", "passage"])(
  "rejects a changed publication after the last verified block for %s",
  async (reader) => {
    const { capture, receipt } = await publish("x".repeat(part + 5), [
      { quote: "x", range: ["0", "1"] },
    ]);
    vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementation(async function (
      this: Blob,
    ) {
      if (this.size === 5)
        await commitRows(db, ["library", library], { expected: 1, rows: [] });
      return new Response(this.stream()).arrayBuffer();
    });
    expect(
      await (reader === "page"
        ? readSavedPage(db, capture)
        : readSavedPassage(db, receipt)),
    ).toBeNull();
  },
);

it("rejects unexpected metadata after the consuming verifier has finished", async () => {
  const { capture } = await publish("x".repeat(part));
  const originalParse = JSON.parse;
  vi.spyOn(JSON, "parse").mockImplementation(
    (...args: Parameters<typeof JSON.parse>) => {
      const details = originalParse(...args) as unknown;
      if (
        typeof details === "object" &&
        details !== null &&
        "selection" in details &&
        "title" in details
      ) {
        details.title = "wrong title";
      }
      return details;
    },
  );
  expect(await readSavedPage(db, capture)).toBeNull();
});
