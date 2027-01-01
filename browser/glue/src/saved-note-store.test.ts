import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import initialize, {
  CapturePlan,
  LocalPageReader,
} from "../../../target/browser-store/openpaper_browser";
import { resumePages, stagePage } from "./extension-capture";
import type { NoteAction } from "./saved-note-dialog";
import { readSavedCopy, readSavedPage } from "./saved-page-store";
import * as storage from "./storage";

await initialize({ module_or_path: browserStoreBinary() });
const database = "openpaper-extension";
const library = "library:11111111-1111-4111-8111-111111111111";
const libraryScope = ["library", library];
const noteNamespace = "saved-passage-note";
const noteScope = (capture: string) => [noteNamespace, library, capture];
const url = "https://example.test/story";
const note = "  <i>🍊</i>\n literal  ";
const show = { op: "show" } as const;
const save = (revision: number, value = note): NoteAction => ({
  op: "save",
  revision,
  note: value,
});
const current = () => true;
const ok = (revision: number, value: string | null) => ({
  ok: true,
  revision,
  note: value,
});
const unavailable = { ok: false, reason: "unavailable" };
const stale = { ok: false, reason: "stale" };
let db: IDBDatabase;

beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  db = await storage.openStore(database, () => {});
  await storage.commitRows(db, ["extension-configuration"], {
    expected: 0,
    rows: [["library", library]],
  });
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const publish = async (prefix = "", quote = "🌙") => {
  const start = String(prefix.length);
  const capture = await stagePage(db, library, {
    url,
    text: prefix + quote + "!",
    selections: quote
      ? [
          {
            quote,
            range: [start, String(prefix.length + Array.from(quote).length)],
          },
        ]
      : [],
  });
  await resumePages(db);
  return capture;
};
const access = async (capture: string) => {
  const copy = await readSavedCopy(db, capture);
  if (!copy?.note) throw Error("Expected a selected saved copy");
  return copy.note;
};

it("opens an unchanged page without loading note data, and reopens storage on each action", async () => {
  const capture = await publish();
  const read = vi.spyOn(storage, "readCheckpoint");
  const first = await access(capture);
  expect(read.mock.calls.some(([, scope]) => scope[0] === noteNamespace)).toBe(
    false,
  );
  const ack = () =>
    storage.readRow(db, ["extension-outbox", capture], "pending");
  const before = await ack();
  const page = await readSavedPage(db, capture);
  const opened = vi.spyOn(indexedDB, "open");
  expect(await first(show, current)).toEqual(ok(0, null));
  const binding = vi.spyOn(CapturePlan.prototype, "local_passage_note");
  expect(await first(save(0), current)).toEqual(ok(1, note));
  const image = await storage.readRow(db, noteScope(capture), "image");
  expect(image).toBe(binding.mock.results.at(-1)?.value);
  expect((await readSavedCopy(db, capture))?.page).toEqual(page);
  expect(await ack()).toEqual(before);
  db.close();
  expect(await first(show, current)).toEqual(ok(1, note));
  expect(opened).toHaveBeenCalledTimes(3);
});

it("compares two editors against the same revision and preserves same-text remove/recreate history", async () => {
  const capture = await publish();
  const [left, right] = await Promise.all([access(capture), access(capture)]);
  expect(
    await Promise.all([left(save(0), current), right(save(0), current)]),
  ).toEqual(expect.arrayContaining([ok(1, note), stale]));
  expect(await left({ op: "remove", revision: 1 }, current)).toEqual(
    ok(2, null),
  );
  expect(await right({ op: "remove", revision: 1 }, current)).toEqual(stale);
  expect(await right(save(2), current)).toEqual(ok(3, note));
  expect(await left(save(1, "changed"), current)).toEqual(stale);
  expect(await right(show, current)).toEqual(ok(3, note));
});

it("withholds note access without an original selection", async () => {
  const capture = await publish("text", "");
  expect(await readSavedCopy(db, capture)).toEqual({
    page: await readSavedPage(db, capture),
    note: null,
  });
});

it("checks the full multipart body after reopening, including bytes outside the selected part", async () => {
  const prefix = "a".repeat(700000);
  const capture = await publish(prefix);
  const bound = await access(capture);
  const finish = vi.spyOn(LocalPageReader.prototype, "finish");
  expect(await bound(save(0), current)).toEqual(ok(1, note));
  expect(finish).toHaveBeenCalledOnce();
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(prefix + "🌙!"),
  );
  const hash = [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  db.transaction("rows", "readwrite")
    .objectStore("rows")
    .put(new Blob(["b" + prefix.slice(1) + "🌙!"]), [
      ...libraryScope,
      "blob/" + hash,
    ]);
  const reads = vi.spyOn(storage, "readCheckpoint");
  expect(await bound(show, current)).toEqual(unavailable);
  expect(reads.mock.calls.some(([, scope]) => scope[0] === noteNamespace)).toBe(
    false,
  );
});

it.each([
  [1, undefined],
  [1, ""],
  [0, "{}"],
  [1, "not an image"],
  [1, 17],
  ["1", undefined],
  [0, undefined],
])(
  "rejects a persisted invalid checkpoint while the verified page remains usable",
  async (generation, value) => {
    const capture = await publish();
    const scope = noteScope(capture);
    const tx = db.transaction(["rows", "revisions"], "readwrite");
    tx.objectStore("revisions").put(generation, scope);
    if (value !== undefined)
      tx.objectStore("rows").put(value, [...scope, "image"]);
    const bound = await access(capture);
    expect(await bound(show, current)).toEqual(unavailable);
    expect(await bound(save(0), current)).toEqual(unavailable);
  },
);

it.each([
  [save(0, "\ud800"), "invalid"],
  [save(0, "  "), "invalid"],
  [save(0, "🍊".repeat(4097)), "size"],
  [{ op: "show", extra: true }, "invalid"],
  [{ op: "save", revision: 0 }, "invalid"],
  [{ op: "remove", revision: 0 }, "invalid"],
  [{ op: "remove", revision: -1 }, "invalid"],
])(
  "rejects malformed actions without creating a row",
  async (action, reason) => {
    const capture = await publish();
    expect(
      await (
        await access(capture)
      )(action as NoteAction, current),
    ).toEqual({ ok: false, reason });
    expect(
      await storage.readCheckpoint(db, noteScope(capture), ["image"]),
    ).toEqual({ generation: 0, values: [undefined] });
  },
);

it.each(["navigation", "publication", "image"])(
  "fences a changed %s inside the write transaction",
  async (change) => {
    const capture = await publish();
    const bound = await access(capture);
    let active = true;
    const commit = storage.commitRows;
    vi.spyOn(storage, "commitRows").mockImplementationOnce(
      async (database, scope, write) => {
        if (change === "navigation") active = false;
        if (change === "publication")
          await commit(database, libraryScope, { expected: 1, rows: [] });
        if (change === "image")
          database
            .transaction("rows", "readwrite")
            .objectStore("rows")
            .put("altered", [...scope, "image"]);
        return commit(database, scope, write);
      },
    );
    expect(await bound(save(0), () => active)).toEqual(unavailable);
    expect(
      (await storage.readCheckpoint(db, noteScope(capture), ["image"]))
        .generation,
    ).toBe(0);
  },
);

it.each(["library", "item", "begin"])(
  "rejects a fully verified replacement with the same capture but different %s",
  async (change) => {
    const captureId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const uuid = vi.spyOn(crypto, "randomUUID");
    uuid.mockReturnValueOnce(captureId).mockReturnValueOnce(itemId);
    const capture = await publish();
    const original = await access(capture);
    db.close();
    vi.stubGlobal("indexedDB", new IDBFactory());
    db = await storage.openStore(database, () => {});
    const replacementLibrary =
      change === "library"
        ? "library:22222222-2222-4222-8222-222222222222"
        : library;
    await storage.commitRows(db, ["extension-configuration"], {
      expected: 0,
      rows: [["library", replacementLibrary]],
    });
    uuid.mockReturnValueOnce(captureId);
    if (change !== "item") uuid.mockReturnValueOnce(itemId);
    const quote = change === "begin" ? "☀" : "🌙";
    const replacement = await stagePage(db, replacementLibrary, {
      url,
      text: quote + "!",
      selections: [{ quote, range: ["0", "1"] }],
    });
    await resumePages(db);
    expect(replacement).toBe(capture);
    const other = await access(replacement);
    expect(await other(save(0), current)).toEqual(ok(1, note));
    expect(await original(show, current)).toEqual(unavailable);
    expect(await original(save(1), current)).toEqual(unavailable);
  },
);

it.each(["revision", "begin", "surrogate", "undefined"])(
  "declines a corrupted %s in an existing image",
  async (problem) => {
    const id = await publish();
    const bound = await access(id);
    await bound(save(0), current);
    const scope = noteScope(id);
    const saved = (await storage.readRow(db, scope, "image")) as string;
    const image = JSON.parse(saved) as {
      begin: string;
      revision: number;
      note: string;
    };
    if (problem === "revision") image.revision++;
    if (problem === "begin") image.begin = "0".repeat(64);
    let value: string | undefined = JSON.stringify(image);
    if (problem === "surrogate") value = value.replace("🍊", "\udc00");
    if (problem === "undefined") value = undefined;
    db.transaction("rows", "readwrite")
      .objectStore("rows")
      .put(value, [...scope, "image"]);
    expect(await bound(show, current)).toEqual(unavailable);
    expect(await bound(save(1), current)).toEqual(unavailable);
  },
);

it("pins a caller's action before waiting, and reports storage loss without creating a database", async () => {
  const capture = await publish();
  const bound = await access(capture);
  const action = { op: "save", revision: 0, note } as const;
  const pending = bound(action, current);
  Object.assign(action, { op: "remove", revision: 1, note: "elsewhere" });
  expect(await pending).toEqual(ok(1, note));
  vi.stubGlobal("indexedDB", new IDBFactory());
  expect(await bound(show, current)).toEqual(unavailable);
  expect(await indexedDB.databases()).toEqual([]);
});

it("discards a read when the tab changes while reading original bytes", async () => {
  const capture = await publish();
  const bound = await access(capture);
  expect(await bound(save(0), current)).toEqual(ok(1, note));
  let live = true;
  vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementationOnce(function (
    this: Blob,
  ) {
    live = false;
    return new Response(this.stream()).arrayBuffer();
  });
  const project = vi.spyOn(CapturePlan.prototype, "local_passage_note");
  expect(await bound(show, () => live)).toEqual(unavailable);
  expect(project).not.toHaveBeenCalled();
});
