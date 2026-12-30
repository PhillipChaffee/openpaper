import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { binding } from "./favorites-transport-fixture";
import { ref, assignment, entry } from "./reading-position-transport-fixture";
import { readingPositionStore } from "./reading-position-store";
import { confirmedScope } from "./confirmed";
import * as storage from "./storage";

const guard = () => {};
const scope = ["reading-positions-v1", ...confirmedScope(binding)];
const key = "row/" + ref.item + "/" + String(ref.generation) + "/" + ref.digest;
const indexKey = key + "/" + String(ref.length);
const enrollmentKey = "enrollment";
let db: IDBDatabase;
let store: ReturnType<typeof readingPositionStore>;
const checkpoint = () =>
  storage.readCheckpoint(db, scope, [enrollmentKey, key]);
const overwrite = async (rows: [string, unknown][]) =>
  storage.commitRows(db, scope, {
    expected: (await checkpoint()).generation,
    rows,
  });

beforeEach(async () => {
  db = await storage.openStore(
    "position-validation-" + crypto.randomUUID(),
    guard,
  );
  store = readingPositionStore(db, binding);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

it("rejects malformed metadata, duplicate identities and ambiguous pending keys", async () => {
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const valid = { token, pending: [indexKey] };
  for (const malformed of [
    null,
    [],
    new Map(Object.entries(valid)),
    { ...valid, token: "invalid" },
    { ...valid, token: token + "\n" },
    { ...valid, token: 4 },
    { ...valid, token: null },
    { ...valid, token: token.slice(0, 14) + "5" + token.slice(15) },
    { ...valid, extra: true },
    { token },
    { ...valid, pending: {} },
    { ...valid, pending: [null] },
    { ...valid, pending: Array<unknown>(1) },
    { ...valid, pending: Object.assign([indexKey], { extra: true }) },
    { ...valid, pending: [indexKey, indexKey] },
    { ...valid, pending: [indexKey, key + "/4"] },
    { ...valid, pending: [key + "/03"] },
    { ...valid, pending: [key + "/3e0"] },
    { ...valid, pending: [key + "/0"] },
    { ...valid, pending: [key + "/4294967296"] },
    { ...valid, pending: [indexKey.toUpperCase()] },
    { ...valid, pending: [indexKey + "/extra"] },
    { ...valid, pending: ["row/invalid"] },
  ]) {
    await overwrite([[enrollmentKey, malformed]]);
    const before = await checkpoint();
    await expect(store.view()).rejects.toBeDefined();
    await expect(store.move(token, ref, 0, guard)).rejects.toBeDefined();
    expect(await checkpoint()).toEqual(before);
  }
});

it("rejects malformed current row envelopes and reducer state", async () => {
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const { values } = await checkpoint();
  const row = values[1] as {
    token: string;
    state: string;
    receipt: string | null;
  };
  const parsed = JSON.parse(row.state) as Record<string, unknown>;
  for (const malformed of [
    null,
    [],
    new Date(),
    { token },
    { ...row, token: null },
    { ...row, token: 4 },
    { ...row, state: 1 },
    { ...row, receipt: "invalid" },
    { ...row, acknowledged: 0 },
    { ...row, acknowledged: 1 },
    { ...row, recoveryFence: "invalid" },
    { ...row, extra: true },
    { ...row, state: "null" },
    { ...row, state: " " + row.state },
    { ...row, state: "{invalid}" },
    {
      ...row,
      state: JSON.stringify({ ...parsed, reference: { ...ref, length: 4 } }),
    },
    {
      ...row,
      state: JSON.stringify({
        ...parsed,
        reference: { ...ref, digest: "aa".repeat(32) },
      }),
    },
    { ...row, state: JSON.stringify({ ...parsed, revision: 4294967296 }) },
    { ...row, state: JSON.stringify({ ...parsed, revision: 0, offset: 0 }) },
    {
      ...row,
      state: JSON.stringify({
        ...parsed,
        pending: { expected_revision: 1, offset: 0, desired: 1 },
      }),
    },
    {
      ...row,
      state: JSON.stringify({
        ...parsed,
        pending: { expected_revision: 0, offset: 0, desired: 3 },
      }),
    },
  ]) {
    await overwrite([[key, malformed]]);
    const before = await checkpoint();
    await expect(store.pending(token, 8)).rejects.toBeDefined();
    expect(await checkpoint()).toEqual(before);
  }
});

it("cross-checks the pending index and current row instead of fabricating pending assignments", async () => {
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const saved = await checkpoint();
  await storage.commitRows(db, scope, {
    expected: saved.generation,
    rows: [],
    remove: [key],
  });
  await expect(store.pending(token, 1)).rejects.toBeDefined();
  await overwrite([
    [key, saved.values[1]],
    [enrollmentKey, { token, pending: [] }],
  ]);
  await expect(store.view(ref)).rejects.toBeDefined();
  await expect(store.move(token, ref, 1, guard)).rejects.toBeDefined();
  await overwrite([[enrollmentKey, { token, pending: [key + "/4"] }]]);
  await expect(store.pending(token, 1)).rejects.toBeDefined();
  await overwrite([
    [enrollmentKey, saved.values[0]],
    [key, { token: crypto.randomUUID(), state: "invalid", receipt: null }],
  ]);
  await expect(store.pending(token, 1)).rejects.toBeDefined();
});

it("rejects malformed generations and a missing enrollment without resetting consent", async () => {
  await store.enable(guard);
  const saved = await checkpoint();
  await storage.commitRows(db, scope, {
    expected: saved.generation,
    rows: [],
    remove: [enrollmentKey],
  });
  const damaged = await checkpoint();
  await expect(store.enable(guard)).rejects.toBeDefined();
  expect(await checkpoint()).toEqual(damaged);
  await overwrite([[enrollmentKey, saved.values[0]]]);
  const tx = db.transaction("revisions", "readwrite");
  tx.objectStore("revisions").put(Number.MAX_SAFE_INTEGER + 1, scope);
  await new Promise<void>((resolve) => {
    tx.oncomplete = () => {
      resolve();
    };
  });
  await expect(store.view()).rejects.toBeDefined();
});

it("reads metadata only and ignores opaque state retired by a new enrollment", async () => {
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const reads = vi.spyOn(storage, "readCheckpoint");
  expect(await store.view()).toMatchObject({ waiting: 1 });
  expect(reads).toHaveBeenCalledTimes(1);
  expect(reads).toHaveBeenCalledWith(db, scope, [enrollmentKey]);
  await store.disable(token, guard);
  await overwrite([[key, { token, state: 42, receipt: null }]]);
  const renewed = await store.enable(guard);
  expect(await store.view(ref)).toMatchObject({ token: renewed, value: null });
  await store.move(renewed, ref, 0, guard);
  expect(await store.pending(renewed, 1)).toEqual([assignment]);
});

it("rejects invalid lengths, identities, nonrecords and offsets at the caller boundary", async () => {
  const token = await store.enable(guard);
  for (const malformed of [
    null,
    [],
    new Map(Object.entries(ref)),
    { ...ref, extra: true },
    { ...ref, item: ref.item.toUpperCase() },
    { ...ref, generation: 0 },
    { ...ref, generation: 2 ** 32 },
    { ...ref, length: -1 },
    { ...ref, length: 2 ** 32 },
    { ...ref, length: NaN },
    { ...ref, digest: "AA".repeat(32) },
    { ...ref, digest: 4 },
    { ...ref, item: 4 },
    { ...ref, generation: "1" },
    {
      ...ref,
      get length() {
        return 3;
      },
    },
  ]) {
    await expect(
      store.move(token, malformed as typeof ref, 0, guard),
    ).rejects.toBeDefined();
  }
  for (const offset of [NaN, -0, -1, 1.5, ref.length, 2 ** 32, "0"]) {
    await expect(
      store.move(token, ref, offset as number, guard),
    ).rejects.toBeDefined();
  }
  for (const receipt of [null, "", 1, crypto.randomUUID() + "\n"]) {
    await expect(
      store.move(token, ref, 0, guard, receipt as string),
    ).rejects.toBeDefined();
  }
  expect(await store.pending(token, 1)).toEqual([]);
});

it("preserves authoritative revision bounds and rejects stale or mismatched acknowledgements", async () => {
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const before = await checkpoint();
  for (const malformed of [
    { ...entry, digest: "00".repeat(32) },
    { ...entry, revision: 0 },
    { ...entry, offset: null },
    { ...entry, offset: NaN },
    { ...entry, revision: 2 ** 32 },
    { ...entry, extra: true },
    new Map(Object.entries(entry)),
  ]) {
    await expect(
      store.confirm(token, assignment, malformed as typeof entry, guard),
    ).rejects.toBeDefined();
  }
  for (const malformed of [
    { ...assignment, offset: 1 },
    { ...assignment, expected_revision: 9 },
    { ...assignment, offset: NaN },
    { ...assignment, extra: true },
  ]) {
    await expect(
      store.confirm(token, malformed, entry, guard),
    ).rejects.toBeDefined();
  }
  expect(await checkpoint()).toEqual(before);
  await store.confirm(token, assignment, entry, guard);
  await expect(
    store.confirm(token, assignment, entry, guard),
  ).rejects.toBeDefined();
  await store.observe(token, ref, { ...entry, revision: 2 ** 32 - 1 }, guard);
  await expect(store.move(token, ref, 1, guard)).rejects.toBeDefined();
  await expect(
    store.observe(
      token,
      ref,
      { ...entry, revision: 2 ** 32 - 1, offset: 1 },
      guard,
    ),
  ).rejects.toBeDefined();
  expect(await store.view(ref)).toMatchObject({
    revision: 2 ** 32 - 1,
    offset: 0,
    value: 0,
  });
});
