import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { confirmedScope } from "./confirmed";
import { favoriteStore } from "./favorite-store";
import * as storage from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const suffix = "63f09071-8103-4f36-be25-a124a1ff21df";
const binding = {
  local: "library:" + suffix,
  remote: {
    server: "server:" + suffix,
    account: "account:" + suffix,
    library: "library:" + suffix,
  },
  device: "device:" + suffix,
  incarnation: "incarnation:" + suffix,
  epoch: "incarnation:" + suffix,
  last_sequence: 0,
};
const ref = { item: "item:" + suffix, generation: 1 };
const next = { ...ref, generation: 2 };
const key = "row/" + ref.item + "/1";
const nextKey = "row/" + ref.item + "/2";
const enrollmentKey = "enrollment";
const scope = ["favorites-v1", ...confirmedScope(binding)];
const guard = () => {};
const collision = "Storage generation changed";
const assignment = { ...ref, expected_revision: 0, favorite: true };
const entry = { ...ref, revision: 1, favorite: true };
let db: IDBDatabase;
let store: ReturnType<typeof favoriteStore>;
const checkpoint = () =>
  storage.readCheckpoint(db, scope, [enrollmentKey, key, nextKey]);
const overwrite = async (rows: [string, unknown][]) =>
  storage.commitRows(db, scope, {
    expected: (await checkpoint()).generation,
    rows,
  });

beforeEach(async () => {
  db = await storage.openStore("favorite-races-" + crypto.randomUUID(), guard);
  store = favoriteStore(db, binding);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

it("rejects corrupt enrollment and duplicate or malformed pending keys", async () => {
  const token = await store.enable([ref], guard);
  for (const enrollment of [
    { token: "invalid", after: 0, pending: [] },
    { token, after: -1, pending: [] },
    { token, after: 0, pending: [key, key] },
    { token, after: 0, pending: ["wrong/" + ref.item + "/1"] },
    { token: null, after: 1, pending: [] },
    { token: null, after: 0, pending: [key] },
  ]) {
    await overwrite([[enrollmentKey, enrollment]]);
    const saved = await checkpoint();
    await expect(store.choose(token, next, true, guard)).rejects.toBeDefined();
    expect(await checkpoint()).toEqual(saved);
  }
});

it("rejects malformed enrollment envelopes and noncanonical pending keys", async () => {
  const token = await store.enable([ref], guard);
  const valid = { token, after: 0, pending: [key] };
  for (const enrollment of [
    null,
    [],
    new Map(Object.entries(valid)),
    { ...valid, extra: true },
    { token, pending: [] },
    { token, pending: [], extra: true },
    { ...valid, token: 42 },
    { ...valid, token: suffix.replace("4f36", "5f36") },
    { ...valid, token: suffix.replace("be25", "7e25") },
    { ...valid, token: token + "\n" },
    { ...valid, after: "0" },
    { ...valid, after: 0.5 },
    { ...valid, after: 2 ** 32 },
    { ...valid, after: NaN },
    { ...valid, pending: {} },
    { ...valid, pending: [null] },
    { ...valid, pending: Array<unknown>(1) },
    { ...valid, pending: Object.assign([key], { extra: true }) },
    { ...valid, pending: ["row"] },
    { ...valid, pending: [key + "/extra"] },
    { ...valid, pending: [key.slice(0, -1) + "01"] },
    { ...valid, pending: [key.slice(0, -1) + "1e0"] },
    { ...valid, pending: [key.slice(0, -1) + "0"] },
    { ...valid, pending: [key.replace(suffix, suffix.toUpperCase())] },
  ]) {
    await overwrite([[enrollmentKey, enrollment]]);
    const before = await checkpoint();
    await expect(store.view([ref])).rejects.toBeDefined();
    expect(await checkpoint()).toEqual(before);
  }
});

it("rejects malformed current row envelopes and tags", async () => {
  const token = await store.enable([ref], guard);
  const { values } = await checkpoint();
  for (const raw of [
    null,
    [],
    new Date(),
    { state: "null" },
    { token: null, state: "null" },
    { token: token + "\n", state: "null" },
    { token },
    { token, state: "null", extra: true },
    { ...(values[1] as object), extra: true },
  ]) {
    await overwrite([[key, raw]]);
    const before = await checkpoint();
    await expect(store.pending(token, 1)).rejects.toBeDefined();
    expect(await checkpoint()).toEqual(before);
  }
});

it("rejects a truncated continuation page without changing the cursor or rows", async () => {
  const token = await store.enable([ref], guard);
  const before = await checkpoint();
  await expect(
    store.receive(token, { after: 0, entries: [entry], more: true }, guard),
  ).rejects.toBeDefined();
  expect(await checkpoint()).toEqual(before);
});

it("rejects a malformed generation checkpoint", async () => {
  const tx = db.transaction("revisions", "readwrite");
  tx.objectStore("revisions").put(-1, scope);
  await new Promise<void>((resolve) => {
    tx.oncomplete = () => {
      resolve();
    };
  });
  await expect(store.view([ref])).rejects.toBeDefined();
});

it("does not treat a lost enrollment as a first opt-in", async () => {
  await store.enable([ref], guard);
  const saved = await checkpoint();
  await storage.commitRows(db, scope, {
    expected: saved.generation,
    rows: [],
    remove: [enrollmentKey],
  });
  const damaged = await checkpoint();
  await expect(store.enable([], guard)).rejects.toBeDefined();
  expect(await checkpoint()).toEqual(damaged);
});

it("rejects malformed, default, or mispositioned state without publishing a partial page", async () => {
  const token = await store.enable([ref, next], guard);
  const { values } = await checkpoint();
  for (const raw of [
    { token, state: "null" },
    { token, state: "{invalid}" },
    { token, state: 123 },
    values[1],
  ]) {
    await overwrite([[nextKey, raw]]);
    const saved = await checkpoint();
    await expect(
      store.receive(
        token,
        {
          after: 0,
          entries: [entry, { ...next, revision: 2, favorite: false }],
          more: false,
        },
        guard,
      ),
    ).rejects.toBeDefined();
    expect(await checkpoint()).toEqual(saved);
  }
});

it("rejects a missing pending row, missing pending index, and obsolete pending tag", async () => {
  const token = await store.enable([ref], guard);
  const enrollment = { token, after: 0, pending: [nextKey] };
  await overwrite([[enrollmentKey, enrollment]]);
  const saved = await checkpoint();
  await expect(store.pending(token, 1)).rejects.toBeDefined();
  await expect(store.choose(token, ref, true, guard)).rejects.toBeDefined();
  expect(await checkpoint()).toEqual(saved);
  await overwrite([
    [enrollmentKey, { ...enrollment, pending: [key] }],
    [key, { token: crypto.randomUUID(), state: "invalid" }],
  ]);
  await expect(store.pending(token, 1)).rejects.toBeDefined();
});

it("ignores old-enrollment state even when its opaque payload was damaged", async () => {
  const token = await store.enable([ref], guard);
  await store.disable(token, guard);
  await overwrite([[key, { token, state: 42 }]]);
  const newer = await store.enable([], guard);
  expect((await store.view([ref])).values).toEqual([null]);
  await store.choose(newer, ref, true, guard);
  expect(await store.pending(newer, 1)).toEqual([assignment]);
});

it("rereads a generation changed between enrollment and row reads", async () => {
  const token = await store.enable([], guard);
  const actual = storage.readCheckpoint;
  vi.spyOn(storage, "readCheckpoint").mockImplementationOnce(
    async (database, keys, rows) => {
      const read = await actual(database, keys, rows);
      await storage.commitRows(database, keys, {
        expected: read.generation,
        rows: [],
      });
      return read;
    },
  );
  await store.choose(token, ref, true, guard);
  expect(await store.pending(token, 1)).toEqual([assignment]);
});

it("limits CAS retries during persistent contention", async () => {
  const token = await store.enable([], guard);
  const actual = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockImplementation(async (database, keys, change) => {
      await actual(database, keys, { expected: change.expected, rows: [] });
      return actual(database, keys, change);
    });
  await expect(store.choose(token, ref, true, guard)).rejects.toThrow(
    collision,
  );
  expect(writes).toHaveBeenCalledTimes(4);
  expect(await store.pending(token, 1)).toEqual([]);
});

it("checks the view fence in the commit transaction and never retries guard failures", async () => {
  const token = await store.enable([ref], guard);
  const snapshot = await checkpoint();
  let checks = 0;
  const fence = () => {
    if (++checks === 3) throw Error(collision);
  };
  await expect(store.confirm(token, assignment, entry, fence)).rejects.toThrow(
    collision,
  );
  expect(checks).toBe(3);
  expect(await checkpoint()).toEqual(snapshot);
});

it("pins the acknowledgement and its original assignment", async () => {
  const token = await store.enable([ref], guard);
  const requested = { ...assignment };
  const replied = { ...entry };
  const confirming = store.confirm(token, requested, replied, guard);
  requested.favorite = false;
  replied.revision = 0;
  await confirming;
  expect(await store.view([ref])).toEqual({
    token,
    after: 0,
    values: [true],
    waiting: 0,
  });
});

it("rejects a late acknowledgement racing a new enrollment", async () => {
  const token = await store.enable([ref], guard);
  const other = favoriteStore(db, binding);
  const actual = storage.commitRows;
  let newer: string | undefined;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      await other.disable(token, guard);
      newer = await other.enable([next], guard);
      return actual(database, keys, change);
    },
  );
  await expect(
    store.confirm(token, assignment, entry, guard),
  ).rejects.toBeDefined();
  expect(await store.view([ref, next])).toEqual({
    token: newer,
    after: 0,
    values: [null, true],
    waiting: 1,
  });
});

it("lets concurrent opt-ins use the same winning token and never reseeds after a race", async () => {
  const [left, right] = await Promise.all([
    store.enable([ref], guard),
    store.enable([next], guard),
  ]);
  expect(left).toBe(right);
  expect((await store.view([ref, next])).waiting).toBe(1);
  await store.disable(left, guard);
  const actual = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      await actual(database, keys, { expected: change.expected, rows: [] });
      return actual(database, keys, change);
    },
  );
  await expect(store.enable([next], guard)).rejects.toBeDefined();
  expect((await store.view([])).token).toBeNull();
});
