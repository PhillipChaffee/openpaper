import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import initialize, {
  LocalPageReader,
} from "../../../target/browser-store/openpaper_browser";
import { resumePages, stagePage } from "./extension-capture";
import { readSavedCopy } from "./saved-page-store";
import * as storage from "./storage";

await initialize({ module_or_path: browserStoreBinary() });
const config = ["extension-configuration"];
const library = "library:11111111-1111-4111-8111-111111111111";
const live = () => true;
let db: IDBDatabase;
beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  db = await storage.openStore("openpaper-extension", () => {});
  await storage.commitRows(db, config, {
    expected: 0,
    rows: [["library", library]],
  });
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const selected = async (text = "original") => {
  const capture = await stagePage(db, library, {
    url: "http://127.0.0.1/story",
    text,
    selections: [{ quote: text.slice(0, 1), range: ["0", "1"] }],
  });
  await resumePages(db);
  const copy = await readSavedCopy(db, capture);
  if (!copy?.note) throw Error("Expected original selection");
  return {
    capture,
    access: copy.note,
    scope: ["saved-passage-note", library, capture],
  };
};

it.each([
  "library",
  "configuration generation",
  "receipt",
  "outbox generation",
  "initial generation",
])(
  "rejects a change to %s after the last snapshot, before staging a first note",
  async (change) => {
    const { capture, access, scope } = await selected();
    const outbox = ["extension-outbox", capture];
    const receipt = (await storage.readRow(
      db,
      outbox,
      "pending",
    )) as Uint8Array;
    const write = storage.commitRows;
    vi.spyOn(storage, "commitRows").mockImplementationOnce(
      (database, keys, edit) => {
        const tx = db.transaction(["rows", "revisions"], "readwrite");
        const rows = tx.objectStore("rows");
        const revisions = tx.objectStore("revisions");
        if (change === "library")
          rows.put("library:22222222-2222-4222-8222-222222222222", [
            ...config,
            "library",
          ]);
        if (change === "configuration generation") revisions.put(2, config);
        if (change === "receipt")
          rows.put(
            receipt.map((byte) => byte ^ 1),
            [...outbox, "pending"],
          );
        if (change === "outbox generation") revisions.put(3, outbox);
        if (change === "initial generation") revisions.put(0, scope);
        return write(database, keys, edit);
      },
    );
    expect(
      await access({ op: "save", revision: 0, note: "literal" }, live),
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(await storage.readRow(db, scope, "image")).toBeUndefined();
  },
);

it("stops at the first unfinished block after navigation and frees the long-page verifier", async () => {
  const { access } = await selected("p".repeat(700000));
  let active = true;
  const slices = vi
    .spyOn(Blob.prototype, "arrayBuffer")
    .mockImplementation(function (this: Blob) {
      active = false;
      return new Response(this.stream()).arrayBuffer();
    });
  const update = vi.spyOn(LocalPageReader.prototype, "update");
  const free = vi.spyOn(LocalPageReader.prototype, "free");
  expect(await access({ op: "show" }, () => active)).toEqual({
    ok: false,
    reason: "unavailable",
  });
  expect(slices).toHaveBeenCalledOnce();
  expect(update).not.toHaveBeenCalled();
  expect(free).toHaveBeenCalledOnce();
});
