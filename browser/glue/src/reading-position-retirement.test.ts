import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { binding } from "./favorites-transport-fixture";
import { ref } from "./reading-position-transport-fixture";
import { readingPositionStore } from "./reading-position-store";
import { favoriteStore } from "./favorite-store";
import { confirmedScope } from "./confirmed";
import * as storage from "./storage";

const guard = () => {};
const scope = ["reading-positions-v1", ...confirmedScope(binding)];
let db: IDBDatabase;
let store: ReturnType<typeof readingPositionStore>;
const checkpoint = () => storage.readCheckpoint(db, scope, ["enrollment"]);

beforeEach(async () => {
  db = await storage.openStore("position-retire-" + crypto.randomUUID(), guard);
  store = readingPositionStore(db, binding);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

it("starts exact retirement synchronously and preserves the next generation and independent consent", async () => {
  const stars = favoriteStore(db, binding);
  const proposal = crypto.randomUUID();
  await stars.enable([], guard, proposal);
  const selected = vi.fn();
  expect(await store.enable(guard, proposal, selected)).toBe(proposal);
  expect(selected).toHaveBeenCalledWith(proposal);
  await store.move(proposal, ref, 1, guard);
  const previous = await checkpoint();
  const transaction = vi.spyOn(db, "transaction");
  const retiring = store.revoke(proposal);
  expect(transaction).toHaveBeenCalledExactlyOnceWith(
    ["rows", "revisions"],
    "readwrite",
    { durability: "strict" },
  );
  expect(await store.view(ref)).toMatchObject({ token: null, waiting: 0 });
  await retiring;
  expect(await checkpoint()).toEqual({
    generation: previous.generation + 1,
    values: [{ token: null, pending: [] }],
  });
  const renewal = await store.enable(guard);
  await store.move(renewal, ref, 0, guard);
  const renewed = await checkpoint();
  await store.revoke(proposal);
  expect(await checkpoint()).toEqual(renewed);
  expect(await store.view(ref)).toMatchObject({ token: renewal, value: 0 });
  expect((await stars.view([])).token).toBe(proposal);
});

it("reports the actual winning generation and never replaces its pending position on duplicate enable", async () => {
  const sibling = readingPositionStore(db, binding);
  const left = crypto.randomUUID();
  const right = crypto.randomUUID();
  const selected = vi.fn();
  const [first, second] = await Promise.all([
    sibling.enable(guard, left),
    store.enable(guard, right, selected),
  ]);
  expect(first).toBe(left);
  expect(second).toBe(left);
  expect(selected).toHaveBeenCalledExactlyOnceWith(left);
  await store.move(left, ref, 1, guard);
  const saved = await checkpoint();
  expect(await store.enable(guard, crypto.randomUUID(), selected)).toBe(left);
  expect(await checkpoint()).toEqual(saved);
});

it("rejects invalid UUIDs and corrupted retirement metadata without replacing consent", async () => {
  for (const invalid of ["invalid", null, crypto.randomUUID() + "\n"]) {
    await expect(store.enable(guard, invalid as string)).rejects.toThrow();
  }
  const token = await store.enable(guard);
  await expect(store.revoke(token + "\n")).rejects.toThrow();
  const previous = await checkpoint();
  await storage.commitRows(db, scope, {
    expected: previous.generation,
    rows: [["enrollment", { token, pending: ["invalid"] }]],
  });
  const corrupt = await checkpoint();
  await expect(store.revoke(token)).rejects.toThrow();
  expect(await checkpoint()).toEqual(corrupt);
});

it("rejects a real generation overflow and does not advance absent or unrelated enrollments", async () => {
  const missing = await checkpoint();
  await store.revoke(crypto.randomUUID());
  expect(await checkpoint()).toEqual(missing);
  const token = await store.enable(guard);
  const tx = db.transaction("revisions", "readwrite");
  tx.objectStore("revisions").put(Number.MAX_SAFE_INTEGER, scope);
  await new Promise<void>((resolve) => {
    tx.oncomplete = () => {
      resolve();
    };
  });
  const before = await checkpoint();
  await expect(store.revoke(token)).rejects.toThrow(
    "Invalid storage generation",
  );
  expect(await checkpoint()).toEqual(before);
  await store.revoke(crypto.randomUUID());
  expect(await checkpoint()).toEqual(before);
});
