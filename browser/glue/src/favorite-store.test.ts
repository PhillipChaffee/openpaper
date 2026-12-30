import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { confirmedScope, type Binding } from "./confirmed";
import {
  favoriteStore,
  type FavoriteRef,
  type FavoriteEntry,
  type FavoriteAssignment,
} from "./favorite-store";
import * as storage from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const id = "550e8400-e29b-41d4-a716-446655440000";
const binding: Binding = {
  local: "library:" + id,
  remote: {
    library: "library:" + id,
    server: "server:" + id,
    account: "account:" + id,
  },
  epoch: "incarnation:" + id,
  incarnation: "incarnation:" + id,
  device: "device:" + id,
  last_sequence: 0,
};
const first = { item: "item:" + id, generation: 1 };
const second = { ...first, generation: 2 };
const third = { ...first, generation: 3 };
const scope = ["favorites-v1", ...confirmedScope(binding)];
const guard = () => {};
const retired = "Retired view";
const cancel = () => {
  throw Error(retired);
};
const assignment = (
  ref: FavoriteRef,
  expected_revision = 0,
  favorite = true,
): FavoriteAssignment => ({ ...ref, expected_revision, favorite });
const entry = (
  ref: FavoriteRef,
  revision: number,
  favorite: boolean,
): FavoriteEntry => ({
  ...ref,
  revision,
  favorite,
});
const page = (after: number, ...entries: ReturnType<typeof entry>[]) => ({
  after,
  entries,
  more: false,
});
let db: IDBDatabase;
let name: string;
let store: ReturnType<typeof favoriteStore>;
const view = () => store.view([first, second, third]);
const checkpoint = () => storage.readCheckpoint(db, scope, []);

beforeEach(async () => {
  name = "favorite-store-" + crypto.randomUUID();
  db = await storage.openStore(name, guard);
  store = favoriteStore(db, binding);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

it("enrolls locally, preserving only opted-in stars and explicit false choices after reopen", async () => {
  expect(await view()).toEqual({
    token: null,
    after: 0,
    values: [null, null, null],
    waiting: 0,
  });
  const token = await store.enable([first], guard);
  expect(await store.enable([second], guard)).toBe(token);
  expect(await view()).toEqual({
    token,
    after: 0,
    values: [true, null, null],
    waiting: 1,
  });
  await store.choose(token, third, false, guard);
  expect(await store.pending(token, 1)).toEqual([assignment(first)]);
  db.close();
  db = await storage.openStore(name, guard);
  store = favoriteStore(db, binding);
  expect(await view()).toEqual({
    token,
    after: 0,
    values: [true, null, false],
    waiting: 1,
  });
  expect(await store.pending(token, 2)).toEqual([assignment(first)]);
});

it("keeps frozen assignments through a later tap and a lost acknowledgement", async () => {
  const token = await store.enable([first], guard);
  const [sent] = await store.pending(token, 1);
  if (!sent) throw Error("Missing assignment");
  await store.choose(token, first, false, guard);
  expect(await store.pending(token, 1)).toEqual([sent]);
  await store.receive(token, page(0, entry(first, 1, true)), guard);
  expect(await store.pending(token, 1)).toEqual([sent]);
  await store.confirm(token, sent, entry(first, 1, true), guard);
  expect(await store.pending(token, 1)).toEqual([assignment(first, 1, false)]);
  await store.confirm(
    token,
    assignment(first, 1, false),
    entry(first, 4, false),
    guard,
  );
  expect(await view()).toEqual({
    token,
    after: 1,
    values: [false, null, null],
    waiting: 0,
  });
  await store.receive(token, page(1, entry(first, 4, false)), guard);
  expect((await view()).after).toBe(4);
});

it("allows a concurrent remote preference to win without a fresh local tap", async () => {
  const token = await store.enable([first], guard);
  await store.confirm(token, assignment(first), entry(first, 2, false), guard);
  expect(await view()).toEqual({
    token,
    after: 0,
    values: [false, null, null],
    waiting: 0,
  });
  await store.receive(token, page(0, entry(second, 1, false)), guard);
  expect(await view()).toEqual({
    token,
    after: 1,
    values: [false, false, null],
    waiting: 0,
  });
});

it("fences older enrollments and clears the cursor and queue", async () => {
  const token = await store.enable([first, second], guard);
  await store.receive(token, page(0, entry(third, 1, true)), guard);
  await store.disable(token, guard);
  expect(await view()).toEqual({
    token: null,
    after: 0,
    values: [null, null, null],
    waiting: 0,
  });
  const next = await store.enable([second], guard);
  expect(next).not.toBe(token);
  await expect(store.pending(token, 1)).rejects.toBeDefined();
  await expect(store.choose(token, first, true, guard)).rejects.toBeDefined();
  await expect(
    store.confirm(token, assignment(first), entry(first, 2, true), guard),
  ).rejects.toBeDefined();
  await expect(
    store.receive(token, page(0, entry(first, 2, true)), guard),
  ).rejects.toBeDefined();
  await expect(store.disable(token, guard)).rejects.toBeDefined();
  expect(await view()).toEqual({
    token: next,
    after: 0,
    values: [null, true, null],
    waiting: 1,
  });
  expect(await store.pending(next, 10)).toEqual([assignment(second)]);
});

it("keeps each account and incarnation isolated and pins binding at construction", async () => {
  const mutable = structuredClone(binding);
  const pinned = favoriteStore(db, mutable);
  mutable.remote.account = "account:550e8400-e29b-41d4-a716-446655440001";
  const foreign = favoriteStore(db, mutable);
  const token = await pinned.enable([first], guard);
  expect(await view()).toEqual({
    token,
    after: 0,
    values: [true, null, null],
    waiting: 1,
  });
  expect((await foreign.view([first])).token).toBeNull();
  const other = favoriteStore(db, {
    ...binding,
    incarnation: "incarnation:550e8400-e29b-41d4-a716-446655440002",
  });
  expect((await other.view([first])).token).toBeNull();
});

it("orders multiple outstanding rows and reads only cursor-advancing pages", async () => {
  const token = await store.enable([third, first, first], guard);
  await store.choose(token, second, true, guard);
  expect(await store.pending(token, 2)).toEqual([
    assignment(first),
    assignment(second),
  ]);
  const entries = Array.from({ length: 64 }, (_, index) =>
    entry({ ...first, generation: index + 20 }, index + 1, true),
  );
  await store.receive(token, { ...page(0, ...entries), more: true }, guard);
  await store.receive(token, page(64, entry(second, 70, true)), guard);
  expect(await store.enable([], guard)).toBe(token);
  expect((await view()).after).toBe(70);
  expect(await store.pending(token, 5)).toEqual([
    assignment(first),
    assignment(second),
    assignment(third),
  ]);
  const before = await checkpoint();
  await store.receive(token, page(70), guard);
  expect(await checkpoint()).toEqual(before);
});

it("rejects invalid inputs without partially writing valid rows", async () => {
  const token = await store.enable([first], guard);
  const before = await checkpoint();
  for (const generation of [0, -1, 0.5, 2 ** 32]) {
    await expect(
      store.choose(token, { ...first, generation }, true, guard),
    ).rejects.toBeDefined();
  }
  for (const limit of [0, -1, 0.5, 2 ** 32]) {
    await expect(store.pending(token, limit)).rejects.toBeDefined();
  }
  for (const after of [-1, 0.5, 1]) {
    await expect(
      store.receive(token, page(after), guard),
    ).rejects.toBeDefined();
  }
  await expect(
    store.receive(
      token,
      page(0, entry(second, 1, true), entry(third, 0, true)),
      guard,
    ),
  ).rejects.toBeDefined();
  await expect(
    store.receive(
      token,
      page(0, entry(second, 1, true), entry(second, 2, false)),
      guard,
    ),
  ).rejects.toBeDefined();
  await expect(
    store.confirm(token, assignment(first), entry(second, 1, true), guard),
  ).rejects.toBeDefined();
  await expect(
    store.confirm(token, assignment(first, 1), entry(first, 2, true), guard),
  ).rejects.toBeDefined();
  expect(await checkpoint()).toEqual(before);
  expect(await view()).toEqual({
    token,
    after: 0,
    values: [true, null, null],
    waiting: 1,
  });
});

it("merges concurrent choices in distinct tabs and aborts after a retired view", async () => {
  const token = await store.enable([], guard);
  const other = favoriteStore(db, binding);
  await Promise.all([
    store.choose(token, first, true, guard),
    other.choose(token, second, true, guard),
  ]);
  expect(await store.pending(token, 2)).toEqual([
    assignment(first),
    assignment(second),
  ]);
  const before = await checkpoint();
  await expect(store.choose(token, third, true, cancel)).rejects.toThrow(
    retired,
  );
  await expect(store.enable([third], cancel)).rejects.toThrow(retired);
  await expect(store.disable(token, cancel)).rejects.toThrow(retired);
  await expect(
    store.receive(token, page(0, entry(third, 1, true)), cancel),
  ).rejects.toThrow(retired);
  expect(await checkpoint()).toEqual(before);
});

it("pins mutable input references before async reads", async () => {
  const seed = { ...first };
  const opening = store.enable([seed], guard);
  seed.generation = second.generation;
  const token = await opening;
  const choice = { ...second };
  const operation = store.choose(token, choice, true, guard);
  choice.generation = third.generation;
  await operation;
  const change = page(0, entry(third, 1, false));
  const receiving = store.receive(token, change, guard);
  change.entries.length = 0;
  await receiving;
  const refs = [{ ...first }];
  const reading = store.view(refs);
  refs[0] = third;
  expect((await reading).values).toEqual([true]);
  expect(await view()).toEqual({
    token,
    after: 1,
    values: [true, true, false],
    waiting: 2,
  });
});
