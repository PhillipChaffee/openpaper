import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import {
  articleHighlightStore,
  type HighlightRef,
} from "./article-highlight-store";
import { confirmedScope } from "./confirmed";
import { positionIdentity } from "./reading-position";
import { applyResourcePage, prepareResourcePoll } from "./resources";
import { commitRows, openStore, readCheckpoint } from "./storage";
import { searchNotes } from "./notes-library-source";

await initializeStore({ module_or_path: browserStoreBinary() });
const suffix = (index: number) =>
  "550e8400-e29b-41d4-a716-" + String(index).padStart(12, "0");
const id = (kind: string, index: number) => `${kind}:${suffix(index)}`;
const binding = {
  local: id("library", 0),
  remote: {
    server: id("server", 0),
    account: id("account", 0),
    library: id("library", 0),
  },
  epoch: id("incarnation", 0),
  device: id("device", 0),
  incarnation: id("incarnation", 0),
  last_sequence: 0,
};
const body = "😀 Cafe\u0301 alpha beta gamma";
const title = "Same title";
const guard = () => {};
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
let db: IDBDatabase;
let outer = 0;
let typed = 0;

/** Record a new accepted change using its canonical command hash.
 * @param effect - Typed command to apply to a synthetic resource stream.
 * @returns Resource event accepted by the normal checkpoint verifier.
 */
async function change(effect: object) {
  const digest = await crypto.subtle.digest("SHA-256", encode(effect));
  const payload_hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    position: ++outer,
    action: "typed",
    record: {
      position: ++typed,
      effect,
      versions: [],
      outcome: {
        operation: id("operation", typed),
        payload_hash,
        result: "Accepted",
      },
    },
  };
}

/** Commit a synthetic page through the production resource API.
 * @param events - Consecutive feed events already assigned positions.
 */
async function publish(events: unknown[]) {
  const poll = await prepareResourcePoll(db, binding);
  await applyResourcePage(db, {
    ...poll,
    frame: encode({
      version: 2,
      destination: binding.remote,
      epoch: binding.epoch,
      stream: "notes-stream",
      start: outer - events.length,
      high_water: outer,
      cursor: String(outer),
      events,
    }),
  });
}

/** Build a new tracked reference and its confirmed article.
 * @param index - Synthetic item identity.
 * @param text - Exact article body.
 * @param heading - Optional captured title; may be absent.
 * @returns Reference used to write/highlight the same article revision.
 */
async function article(
  index: number,
  text = body,
  heading: string | null = title,
) {
  const item = id("item", index);
  const put = {
    position: ++outer,
    action: "put",
    kind: "items",
    generation: 1,
    id: item,
    body: { id: item, title: heading, text },
  };
  await publish([put, await change({ command: "Add", item })]);
  const identity = await positionIdentity(binding, item, text);
  if (!identity) throw Error("Synthetic digest unavailable");
  return { item, generation: 1, digest: identity.digest };
}
const add = (
  ...args: [HighlightRef, number, number, number, string, string?]
) => {
  const [ref, index, start, end, note, text = body] = args;
  return articleHighlightStore(db, binding, ref, text, guard).change({
    op: "add",
    id: id("annotation", index),
    start,
    end,
    note,
  });
};
const find = (query = "", offset = 0, selected = binding) =>
  searchNotes(db, { binding: selected, query, offset });
const scope = (ref: HighlightRef) => [
  "article-highlights-v1",
  ...confirmedScope(binding),
  ref.item,
  String(ref.generation),
  ref.digest,
];
const empty = { rows: [], more: false, partial: false };

beforeEach(async () => {
  db = await openStore("notes-" + crypto.randomUUID(), guard);
  outer = typed = 0;
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

it("returns valid empty pages and rejects invalid offsets and private queries", async () => {
  expect(await find()).toEqual(empty);
  expect(await find("", 24)).toEqual(empty);
  for (const offset of [
    -1,
    0.5,
    Number.NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    await expect(find("", offset)).rejects.toThrow();
  for (const query of [
    '"private',
    "\uD800private",
    "private\uDC00",
    "é".repeat(513),
    "!?",
    "a ".repeat(33),
  ])
    expect(await find(query)).toBeUndefined();
});

it("uses feed and Rust projection order with duplicate titles, Unicode, archived notes and no trashed notes", async () => {
  const first = await article(2);
  const second = await article(1);
  const trashed = await article(3);
  const untitled = await article(4, body, " \uFEFF ");
  await add(first, 2, 8, 13, "beta written");
  const firstRows = await add(first, 1, 0, 7, "");
  const secondRows = await add(second, 3, 14, 24, "gamma");
  await add(trashed, 4, 0, 7, "private trashed");
  const untitledRows = await add(untitled, 5, 8, 13, "untitled");
  await publish([
    await change({
      command: "SetLifecycle",
      items: [second.item],
      lifecycle: "Archived",
    }),
  ]);
  await publish([
    await change({
      command: "SetLifecycle",
      items: [trashed.item],
      lifecycle: "Trashed",
    }),
  ]);

  expect(await find()).toEqual({
    rows: [
      ...firstRows.map((highlight) => ({ ref: first, title, highlight })),
      ...secondRows.map((highlight) => ({ ref: second, title, highlight })),
      ...untitledRows.map((highlight) => ({
        ref: untitled,
        title: "Untitled article",
        highlight,
      })),
    ],
    more: false,
    partial: false,
  });
  expect((await find("CAFÉ"))?.rows.map((row) => row.highlight.id)).toEqual([
    id("annotation", 1),
  ]);
  expect(
    (await find("alpha beta"))?.rows.map((row) => row.highlight.id),
  ).toEqual([id("annotation", 2)]);
  expect((await find('"alpha beta"'))?.rows).toEqual([]);
  expect(
    (await find('"beta written"'))?.rows.map((row) => row.highlight.id),
  ).toEqual([id("annotation", 2)]);
  expect((await find("Same"))?.rows).toEqual([]);
});

it("bounds pages by matching annotations, including a boundary within one article", async () => {
  const long = "a ".repeat(36);
  const first = await article(1, long);
  const second = await article(2, long);
  for (let index = 0; index < 26; index++)
    await add(
      first,
      index,
      index * 2,
      index * 2 + 1,
      index === 0 ? "skip" : "hit",
      long,
    );
  await add(second, 30, 0, 1, "hit", long);
  const transactions = vi.spyOn(db, "transaction");
  const page = await find("hit");
  expect(transactions).toHaveBeenCalledTimes(2);
  transactions.mockRestore();
  expect(page?.rows.map((row) => row.highlight.id)).toEqual(
    Array.from({ length: 24 }, (_, index) => id("annotation", index + 1)),
  );
  expect(page).toMatchObject({ more: true, partial: false });
  expect(await find("hit", 24)).toMatchObject({
    rows: [
      { ref: first, highlight: { id: id("annotation", 25) } },
      { ref: second, highlight: { id: id("annotation", 30) } },
    ],
    more: false,
    partial: false,
  });
  expect(await find("hit", 2)).toMatchObject({
    rows: Array.from({ length: 24 }, (_, index) => ({
      highlight: { id: id("annotation", index === 23 ? 30 : index + 3) },
    })),
    more: false,
    partial: false,
  });
  expect(await find("hit", 26)).toEqual(empty);
});

it("isolates replica, stale generation, digest and unmatched identities and reports malformed images as partial", async () => {
  const first = await article(1);
  const second = await article(2);
  const missing = await article(3);
  const stray = { ...first, item: id("item", 5) };
  const old = { ...first, generation: 2 };
  const staleBody = "old article";
  const digest = (await positionIdentity(binding, first.item, staleBody))
    ?.digest;
  if (!digest) throw Error("Synthetic digest unavailable");
  await add(old, 1, 0, 7, "stale");
  await add(stray, 2, 0, 7, "stray");
  await add({ ...first, digest }, 3, 0, 3, "old", staleBody);
  await add(second, 4, 0, 7, "visible");
  expect(await find()).toMatchObject({
    rows: [{ ref: second, highlight: { id: id("annotation", 4) } }],
    partial: false,
    more: false,
  });
  expect(await find("", 0, { ...binding, device: id("device", 1) })).toEqual(
    empty,
  );
  expect(await find("", 0, { ...binding, last_sequence: 3 })).toEqual(
    await find(),
  );
  await commitRows(db, scope(first), {
    expected: 0,
    rows: [["image", "\uD800"]],
  });
  await commitRows(db, scope(missing), { expected: 0, rows: [] });
  const before = await readCheckpoint(db, scope(first), ["image"]);
  expect(await find()).toMatchObject({
    rows: [{ ref: second }],
    partial: true,
    more: false,
  });
  expect(await find("missing")).toEqual({ ...empty, partial: true });
  expect(await readCheckpoint(db, scope(first), ["image"])).toEqual(before);
});

it("rejects incomplete or corrupt resource checkpoints without exposing stored values", async () => {
  await commitRows(db, ["resources-v2", ...confirmedScope(binding)], {
    expected: 0,
    rows: [
      ["state", new Uint8Array([1])],
      ["cursor", "private"],
    ],
  });
  await expect(find()).rejects.toThrow("Offline notes are unavailable");
});

it("refreshes note revisions and treats unavailable verification metadata as partial", async () => {
  const ref = await article(1);
  const [original] = await add(ref, 1, 0, 7, "initial");
  expect.assert(original);
  expect(await find("initial")).toMatchObject({
    rows: [{ highlight: { revision: 1 } }],
  });
  await articleHighlightStore(db, binding, ref, body, guard).change({
    op: "edit",
    original,
    note: "updated",
  });
  expect(await find("initial")).toEqual(empty);
  expect(await find("updated")).toMatchObject({
    rows: [{ highlight: { revision: 2, note: "updated" } }],
  });
  vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(Error("private"));
  expect(await find()).toEqual({ ...empty, partial: true });
});
