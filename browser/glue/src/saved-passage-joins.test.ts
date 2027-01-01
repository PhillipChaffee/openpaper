import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import initializeStore from "../../../target/browser-store/openpaper_browser";
import { resumePages, stagePage, type Draft } from "./extension-capture";
import {
  readSavedPage,
  readSavedPassage,
  savedPageLabel,
  savedPageSummary,
} from "./saved-page-store";
import { commitRows, openStore, readRow } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const library = "library:11111111-1111-4111-8111-111111111111";
const hostname = "example.test";
const url = "https://example.test/story";
let db: IDBDatabase;

beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
  await commitRows(db, ["extension-configuration"], {
    expected: 0,
    rows: [["library", library]],
  });
});
afterEach(() => {
  db.close();
});

const publish = async (source: Parameters<typeof stagePage>[2]) => {
  const capture = await stagePage(db, library, source);
  const outbox = ["extension-outbox", capture];
  const draft = (await readRow(db, outbox, "pending")) as Draft;
  await resumePages(db);
  const ack = await readRow(db, outbox, "pending");
  if (!(ack instanceof Uint8Array)) throw Error("Missing receipt");
  const {
    payload: { Receipt: receipt },
  } = JSON.parse(new TextDecoder().decode(ack)) as {
    payload: { Receipt: Parameters<typeof savedPageLabel>[1] };
  };
  return { capture, outbox, draft, receipt };
};

const replace = (key: string[], value: unknown) =>
  db.transaction("rows", "readwrite").objectStore("rows").put(value, key);

const layoutSource = {
  url,
  text: "🌕x\ny\nz\nw",
  selections: [{ quote: "x\ny\nz\nw", range: ["1", "8"] as [string, string] }],
  passageJoins: "tsp",
};
const layoutKey = "passage-joins";
it.each(["tsp", ""])(
  "retains local joins %j through acknowledgement and reopen",
  async (passageJoins) => {
    const { outbox, draft, receipt, capture } = await publish({
      ...layoutSource,
      passageJoins,
    });
    const name = db.name;
    db.close();
    db = await openStore(name, () => {});
    const row = await readRow(db, outbox, layoutKey);
    expect(row).toEqual({
      joins: passageJoins,
      digest: expect.stringMatching(/^[0-9a-f]{64}$/u) as unknown,
    });
    expect(draft).not.toHaveProperty("passageJoins");
    expect(new TextDecoder().decode(draft.begin)).not.toContain("passageJoins");
    expect(await readSavedPassage(db, receipt)).toEqual({
      url,
      blob: expect.any(String) as unknown,
      length: 11,
      start: 2,
      end: 9,
      joins: passageJoins,
    });
    expect(await readSavedPage(db, capture)).toEqual({
      title: null,
      url,
      text: layoutSource.text,
      selection: { start: 2, end: 9 },
    });
  },
);

it("declines damaged and swapped evidence while retaining the saved copy", async () => {
  const first = await publish(layoutSource);
  const second = await publish(layoutSource);
  const key = [...first.outbox, layoutKey];
  const row = (await readRow(db, first.outbox, layoutKey)) as {
    digest: string;
    joins: string;
  };
  expect(row).toBeDefined();
  const baseline = await readSavedPassage(db, first.receipt);
  if (!baseline) throw Error("Missing passage");
  expect(baseline.joins).toBe("tsp");
  for (const corruptRow of [
    null,
    undefined,
    [],
    new Date(),
    { ...row, url },
    { ...row, joins: "sss" },
    { ...row, joins: "?" },
    { ...row, joins: "s".repeat(4097) },
    await readRow(db, second.outbox, layoutKey),
  ]) {
    replace(key, corruptRow);
    expect(await savedPageSummary(db, first.receipt)).toEqual({
      label: hostname,
      hasPassage: false,
    });
    expect(await readSavedPassage(db, first.receipt)).toBeNull();
    expect((await readSavedPage(db, first.capture))?.text).toBe(
      layoutSource.text,
    );
  }
});

it("rejects replacement, removal, and addition during the final tab check", async () => {
  const first = await publish(layoutSource);
  const key = [...first.outbox, layoutKey];
  const row = await readRow(db, first.outbox, layoutKey);
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(first.receipt.payload_hash + "sss"),
  );
  const digest = Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const alternate = { digest, joins: "sss" };
  replace(key, alternate);
  expect((await readSavedPassage(db, first.receipt))?.joins).toBe("sss");
  replace(key, row);
  expect(
    await readSavedPassage(db, first.receipt, () => {
      replace(key, alternate);
      return Promise.resolve(true);
    }),
  ).toBeNull();
  expect(
    await readSavedPassage(db, first.receipt, () => {
      db.transaction("rows", "readwrite").objectStore("rows").delete(key);
      return Promise.resolve(true);
    }),
  ).toBeNull();
  expect(
    await readSavedPassage(db, first.receipt, () => {
      replace(key, row);
      return Promise.resolve(true);
    }),
  ).toBeNull();
  expect((await readSavedPage(db, first.capture))?.text).toBe(
    layoutSource.text,
  );
});

it("stages joins only for an eligible local text selection", async () => {
  const stage = async (
    source: Parameters<typeof stagePage>[2],
    destination: Parameters<typeof stagePage>[1] = library,
  ) => {
    const id = await stagePage(db, destination, source);
    return readRow(db, ["extension-outbox", id], layoutKey);
  };
  expect(await stage(layoutSource)).toBeDefined();
  for (const fields of [
    { passageJoins: "t\n" },
    { passageJoins: "ssss" },
    { passageJoins: "t".repeat(4097) },
    { selections: [] },
    { selections: [...layoutSource.selections, ...layoutSource.selections] },
    {
      selections: [
        { quote: "incorrect", range: ["1", "8"] as [string, string] },
      ],
    },
    {
      selections: [{ quote: "\n", range: ["2", "3"] as [string, string] }],
      passageJoins: "",
    },
    { file: new Blob(["attachment"]) },
  ])
    expect(await stage({ ...layoutSource, ...fields })).toBeUndefined();
  expect(await stage({ url, passageJoins: "" })).toBeUndefined();
  expect(
    await stage({ ...layoutSource, text: layoutSource.text.replace("x", "X") }),
  ).toBeUndefined();
  expect(await stage(layoutSource, { desktop: library })).toBeUndefined();
  const { text, selections } = layoutSource;
  expect(await stage({ url, text, selections })).toBeUndefined();
});

it("requires local layout to offer original-page selection of an LF quote while keeping legacy copies readable", async () => {
  const { text, selections } = layoutSource;
  const legacy = await publish({ url, text, selections });
  expect(await savedPageSummary(db, legacy.receipt)).toEqual({
    label: hostname,
    hasPassage: false,
  });
  expect(await savedPageLabel(db, legacy.receipt)).toBe(hostname);
  expect((await readSavedPage(db, legacy.capture))?.text).toBe(text);
  expect(await readSavedPassage(db, legacy.receipt)).not.toHaveProperty(
    "joins",
  );
  const fresh = await publish(layoutSource);
  expect(await savedPageSummary(db, fresh.receipt)).toEqual({
    label: hostname,
    hasPassage: true,
  });
  const single = await publish({
    url,
    text,
    selections: [{ quote: "x", range: ["1", "2"] }],
  });
  expect(await savedPageSummary(db, single.receipt)).toEqual({
    label: hostname,
    hasPassage: true,
  });
  replace([...single.outbox, layoutKey], undefined);
  expect((await savedPageSummary(db, single.receipt))?.hasPassage).toBe(false);
});

it("retains whole-page UTF-16 offsets for layout evidence in a later article part", async () => {
  const prefix = "x".repeat(524288) + "🌕";
  const quote = "a\nb";
  const capture = await publish({
    url,
    text: prefix + quote,
    selections: [{ quote, range: ["524289", "524292"] }],
    passageJoins: "p",
  });
  expect(await readSavedPassage(db, capture.receipt)).toMatchObject({
    start: prefix.length,
    end: prefix.length + quote.length,
    joins: "p",
  });
});
