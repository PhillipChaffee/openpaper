import "fake-indexeddb/auto";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { beforeAll, expect, it } from "vitest";
import { initSync } from "../../../target/search-browser/openpaper_search";
import { openSearch } from "./search-store";

const dbPrefix = "openpaper-search-v1/";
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
  expected: string,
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
    ...batch(await index.generation(), documents),
    rebuild: true,
  });
  expect(version).toMatch(/:1$/);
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
  await expect(reopened.indexRevision(batch("obsolete", []))).rejects.toThrow(
    "Stale",
  );
  await expect(
    reopened.indexRevision(
      batch(version, [doc(1, "replacement"), doc(1, "other")]),
    ),
  ).rejects.toThrow("Duplicate");
  expect(await reopened.generation()).toBe(version);
  await reopened.indexRevision(
    batch(version, [doc(1, "replacement")], [id(3)]),
  );
  await expect(
    reopened.query({ ...search, cursor: first.next ?? "" }),
  ).rejects.toBeDefined();
  expect((await reopened.query({ ...search, limit: 100 })).hits.length).toBe(2);
  const rebuilt = await reopened.indexRevision({
    ...batch(await reopened.generation(), [doc(1, "recovered")]),
    rebuild: true,
  });
  expect(rebuilt).toMatch(/:3$/);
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
  await index.indexRevision(
    batch(await index.generation(), [doc(1, "recovered")]),
  );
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
    const request = indexedDB.open(dbPrefix + scoped, 3);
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
    batch(await index.generation(), [doc(1, "common rare"), doc(2, "common")]),
  );
  const rare = await index.query({ ...search, text: "common rare" });
  expect(rare.hits).toHaveLength(1);
  const raw = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbPrefix + scoped);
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
  expect(await index.generation()).toMatch(/:1$/);
  await index.indexRevision({
    ...batch(await index.generation(), [doc(1, "restored")]),
    rebuild: true,
  });
  expect(
    (await index.query({ ...search, text: "restored" })).hits,
  ).toHaveLength(1);
  index.close();
});

it("rejects a reader and writer from a previous incarnation at the same generation", async () => {
  const scoped = "library:66666666-1111-4111-8111-111111111111";
  const original = await openSearch(scoped);
  const old = await original.indexRevision(
    batch(await original.generation(), [doc(4, "common"), doc(5, "common")]),
  );
  const cursor =
    (await original.query({ ...search, text: "common" })).next ?? "";
  original.close();
  await new Promise<void>((resolve, reject) => {
    const drop = indexedDB.deleteDatabase(dbPrefix + scoped);
    drop.onsuccess = () => {
      resolve();
    };
    drop.onerror = () => {
      reject(drop.error ?? new Error("Delete failed"));
    };
  });
  const fresh = await openSearch(scoped);
  const version = await fresh.indexRevision(
    batch(await fresh.generation(), [doc(1, "common"), doc(2, "common")]),
  );
  await expect(
    fresh.query({ ...search, text: "common", cursor }),
  ).rejects.toBeDefined();
  await expect(
    fresh.indexRevision(batch(old, [doc(1, "stale")])),
  ).rejects.toBeDefined();
  expect(await fresh.generation()).toBe(version);
  fresh.close();
});

it("rejects a mixed invalid deletion before publishing any replacement", async () => {
  const scoped = "library:77777777-1111-4111-8111-111111111111";
  const index = await openSearch(scoped);
  const version = await index.indexRevision(
    batch(await index.generation(), [doc(1, "preserved")]),
  );
  await expect(
    index.indexRevision(
      batch(version, [doc(2, "replacement")], [id(1), "wrong"]),
    ),
  ).rejects.toBeDefined();
  expect(await index.generation()).toBe(version);
  expect(
    (await index.query({ ...search, text: "preserved" })).hits,
  ).toHaveLength(1);
  await index.indexRevision(batch(version, [], [id(99)]));
  index.close();
});

it("releases bounded candidate slices and rejects a scan interrupted by a writer", async () => {
  const scoped = "library:88888888-1111-4111-8111-111111111111";
  const index = await openSearch(scoped);
  const writer = await openSearch(scoped);
  const version = await index.indexRevision(
    batch(
      await index.generation(),
      Array.from({ length: 150 }, (_, n) => doc(n, "common phrase")),
    ),
  );
  const reverse = { ...search, text: '"phrase common"' };
  expect((await index.query(reverse)).hits).toEqual([]);
  const scan = expect(index.query(reverse)).rejects.toThrow("changed");
  await writer.indexRevision(batch(version, [doc(2, "changed")]));
  await scan;
  await expect(
    index.indexRevision(batch(version, [], Array<string>(10001).fill(id(1)))),
  ).rejects.toThrow("large");
  await expect(
    index.indexRevision(batch(version, ["x".repeat(32 * 1024 * 1024 + 1)])),
  ).rejects.toThrow("large");
  index.close();
  writer.close();
});

it("preserves a version-one index during incarnation migration", async () => {
  const scoped = "library:99999999-1111-4111-8111-111111111111";
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(dbPrefix + scoped, 1);
    request.onupgradeneeded = () => {
      const docs = request.result.createObjectStore("docs", {
        keyPath: "item",
      });
      docs.createIndex("terms", "terms", { multiEntry: true });
      docs.put({
        item: id(1),
        source: doc(1, "existing"),
        terms: ["existing"],
      });
      request.result.createObjectStore("meta").put(17, "generation");
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => {
      reject(request.error ?? new Error("Migration failed"));
    };
  });
  const index = await openSearch(scoped);
  expect(await index.generation()).toMatch(/^[0-9a-f]{32}:17$/);
  expect(
    (await index.query({ ...search, text: "existing" })).hits,
  ).toHaveLength(1);
  index.close();
});
