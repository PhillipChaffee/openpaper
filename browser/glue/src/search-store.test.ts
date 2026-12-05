import "fake-indexeddb/auto";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { beforeAll, expect, it } from "vitest";
import { initSync } from "../../../target/search-browser/openpaper_search";
import { openSearch } from "./search-store";

const library = "library:11111111-1111-4111-8111-111111111111";
const elsewhere = "library:22222222-1111-4111-8111-111111111111";
const id = (n: number) =>
  "item:11111111-1111-4111-8111-" + n.toString(16).padStart(12, "0");
const doc = (n: number, body: string) =>
  JSON.stringify({
    item: id(n),
    revision: "55".repeat(32),
    body,
    title: "",
    notes: [],
    archived: true,
  });
const batch = (
  expected: number,
  documents: string[],
  deleted: string[] = [],
) => ({ expected, documents, deleted, rebuild: false });
const search = {
  text: '"Café 東京"',
  field: "body",
  archived: true,
  limit: 1,
} as const;

beforeAll(() => {
  initSync({
    module: Uint8Array.from(
      readFixture("../../target/search-browser/openpaper_search_bg.wasm"),
    ),
  });
});

it("reopens a scoped index and invalidates continuations after changes", async () => {
  const index = await openSearch(library);
  const documents = [1, 2, 3, 4, 5].map((n) =>
    doc(n, n === 2 ? "東京 cafe" : "😀 Cafe\u0301 — 東京"),
  );
  const version = await index.indexRevision({
    ...batch(0, documents),
    rebuild: true,
  });
  expect(version).toBe(1);
  index.close();
  const reopened = await openSearch(library);
  expect(await reopened.generation()).toBe(version);
  const first = await reopened.query(search);
  expect(JSON.parse(first.hits[0] ?? "null")).toMatchObject({
    item: id(1),
    ranges: [{ field: "body", range: ["2", "12"] }],
  });
  const second = await reopened.query({ ...search, cursor: first.next ?? "" });
  const third = await reopened.query({ ...search, cursor: second.next ?? "" });
  expect(JSON.parse(third.hits[0] ?? "null")).toMatchObject({ item: id(4) });
  const other = await openSearch(elsewhere);
  expect(await other.query(search)).toEqual({ hits: [] });
  await expect(
    other.query({ ...search, cursor: first.next ?? "" }),
  ).rejects.toBeDefined();
  await expect(reopened.indexRevision(batch(0, []))).rejects.toThrow("Stale");
  await expect(
    reopened.indexRevision(batch(1, [doc(1, "replacement"), doc(1, "other")])),
  ).rejects.toThrow("Duplicate");
  expect(await reopened.generation()).toBe(1);
  await reopened.indexRevision(batch(1, [doc(1, "replacement")], [id(3)]));
  await expect(
    reopened.query({ ...search, cursor: first.next ?? "" }),
  ).rejects.toBeDefined();
  expect((await reopened.query({ ...search, limit: 100 })).hits.length).toBe(2);
  const rebuilt = await reopened.indexRevision({
    ...batch(2, [doc(1, "recovered")]),
    rebuild: true,
  });
  expect(rebuilt).toBe(3);
  expect(await reopened.query(search)).toEqual({ hits: [] });
  expect(
    (await reopened.query({ ...search, text: "recovered" })).hits.length,
  ).toBe(1);
  for (const limit of [0, 101, 0.5])
    await expect(reopened.query({ ...search, limit })).rejects.toThrow(
      "page size",
    );
  await expect(reopened.query({ ...search, text: '"' })).rejects.toBeDefined();
  reopened.close();
  other.close();
});

it("discards a batch that aborts after clearing the previous snapshot", async () => {
  const index = await openSearch(
    "library:33333333-1111-4111-8111-111111111111",
  );
  await index.indexRevision(batch(0, [doc(1, "recovered")]));
  const generation = await index.generation();
  const invalid = [undefined] as unknown as string[];
  await expect(
    index.indexRevision({ ...batch(generation, [], invalid), rebuild: true }),
  ).rejects.toBeDefined();
  expect(await index.generation()).toBe(generation);
  expect(
    (await index.query({ ...search, text: "recovered" })).hits.length,
  ).toBe(1);
  index.close();
});

it("yields an old connection on upgrade and rejects an incompatible schema", async () => {
  const scoped = "library:44444444-1111-4111-8111-111111111111";
  const index = await openSearch(scoped);
  const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("openpaper-search-v1/" + scoped, 2);
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error("Upgrade failed"));
    };
  });
  upgraded.close();
  await expect(index.generation()).rejects.toBeDefined();
  await expect(openSearch(scoped)).rejects.toBeDefined();
});

it("rejects a corrupt derived row and rebuilds from an authoritative snapshot", async () => {
  const scoped = "library:55555555-1111-4111-8111-111111111111";
  const index = await openSearch(scoped);
  await index.indexRevision(
    batch(0, [doc(1, "common rare"), doc(2, "common")]),
  );
  const rare = await index.query({ ...search, text: "common rare" });
  expect(rare.hits).toHaveLength(1);
  const raw = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("openpaper-search-v1/" + scoped);
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error("Open failed"));
    };
  });
  await new Promise<void>((resolve, reject) => {
    const tx = raw.transaction("docs", "readwrite");
    tx.objectStore("docs").put({
      item: id(1),
      terms: ["rare"],
      source: "damaged",
    });
    tx.oncomplete = () => {
      resolve();
    };
    tx.onabort = () => {
      reject(tx.error ?? new Error("Aborted"));
    };
  });
  raw.close();
  await expect(index.query({ ...search, text: "rare" })).rejects.toThrow(
    "aborted",
  );
  expect(await index.generation()).toBe(1);
  await index.indexRevision({
    ...batch(1, [doc(1, "restored")]),
    rebuild: true,
  });
  expect(
    (await index.query({ ...search, text: "restored" })).hits,
  ).toHaveLength(1);
  index.close();
});
