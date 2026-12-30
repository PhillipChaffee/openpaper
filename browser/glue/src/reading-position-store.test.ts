import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { binding } from "./favorites-transport-fixture";
import type { PositionRef } from "./reading-position-transport";
import { readingPositionStore } from "./reading-position-store";
import { favoriteStore } from "./favorite-store";
import { openStore } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const ref = {
  item: "item:550e8400-e29b-41d4-a716-446655440000",
  generation: 1,
  digest: "67".repeat(32),
  length: 20,
};
const next = { ...ref, generation: 2 };
const changed = { ...ref, digest: "ab".repeat(32) };
const guard = () => {};
const assignment = (
  reference: PositionRef,
  expected_revision: number,
  offset: number,
) => ({
  ...reference,
  expected_revision,
  offset,
});
const entry = (
  { item, generation, digest }: PositionRef,
  revision: number,
  offset: number | null,
) => ({
  item,
  generation,
  digest,
  revision,
  offset,
});
const empty = { revision: 0, offset: null, value: null, receipt: null };
let name: string;
let db: IDBDatabase;
let store: ReturnType<typeof readingPositionStore>;

beforeEach(async () => {
  name = "reading-store-" + crypto.randomUUID();
  db = await openStore(name, guard);
  store = readingPositionStore(db, binding);
});
afterEach(() => {
  db.close();
});

it("opens empty, queues only movements, and survives a storage restart", async () => {
  expect(await store.view(ref)).toEqual({ token: null, waiting: 0, ...empty });
  const token = await store.enable(guard);
  expect(await store.enable(guard)).toBe(token);
  expect(await store.view(ref)).toEqual({ token, waiting: 0, ...empty });
  expect(await store.pending(token, 8)).toEqual([]);
  await store.observe(token, ref, entry(ref, 0, null), guard);
  expect(await store.pending(token, 8)).toEqual([]);
  await store.move(token, ref, 0, guard);
  await store.move(token, ref, 3, guard);
  db.close();
  db = await openStore(name, guard);
  store = readingPositionStore(db, binding);
  expect(await store.view(ref)).toEqual({
    token,
    waiting: 1,
    ...empty,
    value: 3,
  });
  expect(await store.view()).toEqual({ token, waiting: 1, ...empty });
  expect(await store.pending(token, 1)).toEqual([assignment(ref, 0, 0)]);
  expect(
    await store.confirm(token, assignment(ref, 0, 0), entry(ref, 1, 0), guard),
  ).toMatchObject({ revision: 1, offset: 0, value: 3, conflict: false });
  expect(await store.pending(token, 1)).toEqual([assignment(ref, 1, 3)]);
});

it("preserves first enqueue order and selects one exact preferred row", async () => {
  const token = await store.enable(guard);
  for (const reference of [next, changed, ref])
    await store.move(token, reference, 1, guard);
  await store.move(token, next, 2, guard);
  expect(await store.pending(token, 2)).toEqual([
    assignment(next, 0, 1),
    assignment(changed, 0, 1),
  ]);
  const preferred = await store.pending(token, 2, ref);
  expect(preferred).toEqual([assignment(ref, 0, 1), assignment(next, 0, 1)]);
  expect(Object.isFrozen(preferred[0])).toBe(true);
  expect(await store.pending(token, 1, { ...ref, generation: 3 })).toEqual([
    assignment(next, 0, 1),
  ]);
  expect(
    await store.pending(token, 1, { ...ref, length: ref.length + 1 }),
  ).toEqual([assignment(next, 0, 1)]);
  await store.confirm(
    token,
    assignment(changed, 0, 1),
    entry(changed, 1, 1),
    guard,
  );
  expect(await store.pending(token, 8)).toEqual([
    assignment(next, 0, 1),
    assignment(ref, 0, 1),
  ]);
  for (const limit of [0, -1, 1.5, 9, NaN, Infinity, "1"]) {
    await expect(store.pending(token, limit as number)).rejects.toBeDefined();
  }
});

it("replays a lost acknowledgement and retains the queued document order", async () => {
  const token = await store.enable(guard);
  await store.move(token, ref, 1, guard);
  await store.move(token, next, 2, guard);
  await store.move(token, ref, 4, guard);
  await store.observe(token, ref, entry(ref, 1, 1), guard);
  expect(await store.pending(token, 8)).toEqual([
    assignment(ref, 0, 1),
    assignment(next, 0, 2),
  ]);
  expect(
    await store.confirm(token, assignment(ref, 0, 1), entry(ref, 1, 1), guard),
  ).toMatchObject({
    revision: 1,
    offset: 1,
    value: 4,
    conflict: false,
  });
  expect(await store.pending(token, 8)).toEqual([
    assignment(ref, 1, 4),
    assignment(next, 0, 2),
  ]);
  await store.observe(token, ref, entry(ref, 3, 8), guard);
  expect(
    await store.confirm(token, assignment(ref, 1, 4), entry(ref, 2, 4), guard),
  ).toMatchObject({
    revision: 3,
    offset: 8,
    value: 8,
    conflict: true,
  });
  expect(await store.pending(token, 8)).toEqual([assignment(next, 0, 2)]);
});

it("revokes and renews enrollment while preserving independent device and Favorites consent", async () => {
  const stars = favoriteStore(db, binding);
  const starred = await stars.enable(
    [{ item: ref.item, generation: ref.generation }],
    guard,
  );
  const mutable = structuredClone(binding);
  const pinned = readingPositionStore(db, mutable);
  const token = await pinned.enable(guard);
  mutable.remote.account = mutable.remote.account.replace(/0$/u, "1");
  const foreign = readingPositionStore(db, mutable);
  const other = readingPositionStore(db, {
    ...binding,
    device: binding.device.replace(/0$/u, "1"),
  });
  await pinned.move(token, ref, 0, guard);
  expect((await foreign.view(ref)).token).toBeNull();
  expect((await other.view(ref)).token).toBeNull();
  expect((await store.view(ref)).value).toBe(0);
  await store.disable(token, guard);
  expect(await store.view(ref)).toEqual({ token: null, waiting: 0, ...empty });
  const renewed = await store.enable(guard);
  expect(renewed).not.toBe(token);
  expect(await store.view(ref)).toEqual({
    token: renewed,
    waiting: 0,
    ...empty,
  });
  await expect(store.pending(token, 1)).rejects.toBeDefined();
  await expect(store.move(token, ref, 0, guard)).rejects.toBeDefined();
  await expect(
    store.observe(token, ref, entry(ref, 1, 0), guard),
  ).rejects.toBeDefined();
  await expect(
    store.confirm(token, assignment(ref, 0, 0), entry(ref, 1, 0), guard),
  ).rejects.toBeDefined();
  await expect(store.disable(token, guard)).rejects.toBeDefined();
  expect(
    (await stars.view([{ item: ref.item, generation: ref.generation }])).token,
  ).toBe(starred);
});

it("consumes a user receipt once, preserving it through acknowledgement and newer authority", async () => {
  const token = await store.enable(guard);
  const receipt = crypto.randomUUID();
  await store.move(token, ref, 6, guard, receipt);
  await store.confirm(token, assignment(ref, 0, 6), entry(ref, 1, 6), guard);
  await store.observe(token, ref, entry(ref, 2, 0), guard);
  await store.move(token, ref, 6, guard, receipt);
  expect(await store.pending(token, 1)).toEqual([]);
  expect(await store.view(ref)).toEqual({
    token,
    waiting: 0,
    revision: 2,
    offset: 0,
    value: 0,
    receipt,
  });
  await store.move(token, ref, 4, guard);
  expect((await store.view(ref)).receipt).toBe(receipt);
  await store.move(token, ref, 6, guard, receipt);
  expect((await store.view(ref)).value).toBe(4);
  const another = crypto.randomUUID();
  await store.move(token, ref, 3, guard, another);
  expect((await store.view(ref)).receipt).toBe(another);
});

it("copies caller-owned references and replies before the first asynchronous read", async () => {
  const token = await store.enable(guard);
  const selection = { ...ref };
  const moving = store.move(token, selection, 2, guard);
  selection.generation = 7;
  await moving;
  const sent = assignment(ref, 0, 2);
  const replied = entry(ref, 1, 2);
  const confirming = store.confirm(token, sent, replied, guard);
  sent.offset = 8;
  replied.revision = 8;
  expect(await confirming).toMatchObject({ revision: 1, offset: 2, value: 2 });
  const observed = entry(ref, 2, 5);
  const observing = store.observe(token, ref, observed, guard);
  observed.offset = 0;
  expect(await observing).toMatchObject({ revision: 2, offset: 5, value: 5 });
});

it("resolves two-device conflicts and preserves exact zero rewinds", async () => {
  const other = readingPositionStore(db, {
    ...binding,
    device: binding.device.replace(/0$/u, "1"),
  });
  const token = await store.enable(guard);
  const remote = await other.enable(guard);
  await store.move(token, ref, 9, guard);
  await other.move(remote, ref, 7, guard);
  expect(
    await other.confirm(remote, assignment(ref, 0, 7), entry(ref, 1, 7), guard),
  ).toMatchObject({ conflict: false });
  await store.move(token, ref, 3, guard);
  expect(
    await store.confirm(token, assignment(ref, 0, 9), entry(ref, 1, 7), guard),
  ).toMatchObject({ conflict: true, revision: 1, offset: 7, value: 7 });
  expect(await store.pending(token, 8)).toEqual([]);
  await store.move(token, ref, 0, guard);
  await store.confirm(token, assignment(ref, 1, 0), entry(ref, 2, 0), guard);
  expect(
    await other.observe(remote, ref, entry(ref, 2, 0), guard),
  ).toMatchObject({ revision: 2, offset: 0, value: 0 });
  expect((await store.view(changed)).value).toBeNull();
  await expect(
    store.view({ ...ref, length: ref.length + 1 }),
  ).rejects.toBeDefined();
});
