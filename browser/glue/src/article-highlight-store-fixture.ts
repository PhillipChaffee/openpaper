import "fake-indexeddb/auto";
import { afterEach, beforeEach, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { confirmedScope } from "./confirmed";
import { articleHighlightStore } from "./article-highlight-store";
import * as storage from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const suffix = "550e8400-e29b-41d4-a716-446655440001";
const alternate = "550e8400-e29b-41d4-a716-446655440002";
const incarnation = "incarnation:";
const hexRadix = 16;
const hexDigits = 2;
const binding = {
  local: "library:" + suffix,
  remote: {
    server: "server:" + suffix,
    account: "account:" + suffix,
    library: "library:" + suffix,
  },
  epoch: incarnation + suffix,
  device: "device:" + suffix,
  incarnation: incarnation + suffix,
  last_sequence: 0,
};
const text = "😀 repeat אב repeat";
const digest = async (body: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)),
    ),
    (byte) => byte.toString(hexRadix).padStart(hexDigits, "0"),
  ).join("");
const ref = {
  item: "item:" + suffix,
  generation: 1,
  digest: await digest(text),
};
const scope = [
  "article-highlights-v1",
  ...confirmedScope(binding),
  ref.item,
  String(ref.generation),
  ref.digest,
];
const first = "annotation:" + suffix;
const second = "annotation:" + alternate;
const note = "literal 🌱 <b>\nאב\u0000";
const add = { op: "add", id: first, start: 2, end: 8, note } as const;
const later = { op: "add", id: second, start: 12, end: 18, note: "" } as const;
const edit = { op: "edit", id: first, revision: 1, note: "updated" } as const;
const row = { id: first, revision: 1, start: 2, end: 8, quote: "repeat", note };
const collision = "Storage generation changed";
let db: IDBDatabase;
let store: ReturnType<typeof articleHighlightStore>;
const guard = () => {};
const checkpoint = () => storage.readCheckpoint(db, scope, ["image"]);
const overwrite = async (value: unknown) =>
  storage.commitRows(db, scope, {
    expected: (await checkpoint()).generation,
    rows: [["image", value]],
  });

beforeEach(async () => {
  db = await storage.openStore("highlights-" + crypto.randomUUID(), guard);
  store = articleHighlightStore(db, binding, ref, text, guard);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

export {
  db,
  store,
  binding,
  ref,
  text,
  guard,
  checkpoint,
  overwrite,
  scope,
  first,
  second,
  alternate,
  incarnation,
  digest,
  add,
  later,
  edit,
  row,
  collision,
};
