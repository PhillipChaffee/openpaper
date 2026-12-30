import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { binding } from "./favorites-transport-fixture";
import { ref, assignment, entry } from "./reading-position-transport-fixture";
import { readingPositionStore } from "./reading-position-store";
import { confirmedScope } from "./confirmed";
import * as storage from "./storage";

const guard = () => {};
const next = { ...ref, generation: ref.generation + 1 };
const scope = ["reading-positions-v1", ...confirmedScope(binding)];
const collision = "Storage generation changed";
let db: IDBDatabase;
let store: ReturnType<typeof readingPositionStore>;
const checkpoint = () => storage.readCheckpoint(db, scope, ["enrollment"]);

beforeEach(async () => {
  db = await storage.openStore("position-races-" + crypto.randomUUID(), guard);
  store = readingPositionStore(db, binding);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

it("merges racing writers while keeping a single winning enrollment", async () => {
  const another = readingPositionStore(db, binding);
  const [left, right] = await Promise.all([
    store.enable(guard),
    another.enable(guard),
  ]);
  expect(left).toBe(right);
  await Promise.all([
    store.move(left, ref, 1, guard),
    another.move(right, next, 2, guard),
  ]);
  expect(await store.pending(left, 8)).toEqual([
    { ...ref, expected_revision: 0, offset: 1 },
    { ...next, expected_revision: 0, offset: 2 },
  ]);
});

it("fails closed on a late acknowledgement racing an opt-out and renewal", async () => {
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const another = readingPositionStore(db, binding);
  const actual = storage.commitRows;
  let newer: string | undefined;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      await another.disable(token, guard);
      newer = await another.enable(guard);
      return actual(database, keys, change);
    },
  );
  await expect(
    store.confirm(token, assignment, entry, guard),
  ).rejects.toBeDefined();
  expect(await store.view(ref)).toEqual({
    token: newer,
    waiting: 0,
    revision: 0,
    offset: null,
    value: null,
    receipt: null,
  });
});

it("does not opt back in after a racing consent change returns to disabled", async () => {
  const another = readingPositionStore(db, binding);
  const actual = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      const intervening = await another.enable(guard);
      await another.revoke(intervening);
      return actual(database, keys, change);
    },
  );
  const selected = vi.fn();
  await expect(
    store.enable(guard, crypto.randomUUID(), selected),
  ).rejects.toBeDefined();
  expect(selected).not.toHaveBeenCalled();
  expect((await store.view()).token).toBeNull();
});

it("retries a snapshot if its scope generation changes between reads", async () => {
  const token = await store.enable(guard);
  const actual = storage.readCheckpoint;
  vi.spyOn(storage, "readCheckpoint").mockImplementationOnce(
    async (database, keys, rows) => {
      const snapshot = await actual(database, keys, rows);
      await storage.commitRows(database, keys, {
        expected: snapshot.generation,
        rows: [],
      });
      return snapshot;
    },
  );
  await store.move(token, ref, 0, guard);
  expect(await store.pending(token, 1)).toEqual([assignment]);
});

it("returns a renewed view instead of projecting stale pending state", async () => {
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const actual = storage.readCheckpoint;
  let newer: string | undefined;
  vi.spyOn(storage, "readCheckpoint").mockImplementationOnce(
    async (database, keys, rows) => {
      const snapshot = await actual(database, keys, rows);
      await store.disable(token, guard);
      newer = await store.enable(guard);
      return snapshot;
    },
  );
  expect(await store.view(ref)).toMatchObject({
    token: newer,
    waiting: 0,
    value: null,
  });
});

it("limits generation retries and preserves state after the aborted writes", async () => {
  const token = await store.enable(guard);
  const actual = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockImplementation(async (database, keys, change) => {
      await actual(database, keys, { expected: change.expected, rows: [] });
      return actual(database, keys, change);
    });
  await expect(store.move(token, ref, 0, guard)).rejects.toThrow(collision);
  expect(writes).toHaveBeenCalledTimes(4);
  expect(await store.pending(token, 1)).toEqual([]);
});

it("checks guard around each read and inside the actual atomic transaction", async () => {
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const saved = await checkpoint();
  let checks = 0;
  const fence = () => {
    if (++checks === 5) throw Error(collision);
  };
  await expect(store.confirm(token, assignment, entry, fence)).rejects.toThrow(
    collision,
  );
  expect(checks).toBe(5);
  expect(await checkpoint()).toEqual(saved);
  expect(await store.pending(token, 1)).toEqual([assignment]);
});

it("rejects a non-CAS failure without retrying or consuming a movement receipt", async () => {
  const token = await store.enable(guard);
  const saved = await checkpoint();
  const receipt = crypto.randomUUID();
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockRejectedValueOnce(Error("Device storage full"));
  await expect(store.move(token, ref, 0, guard, receipt)).rejects.toThrow(
    "Device storage full",
  );
  expect(writes).toHaveBeenCalledTimes(1);
  expect(await checkpoint()).toEqual(saved);
  expect((await store.view(ref)).receipt).toBeNull();
  await store.move(token, ref, 0, guard, receipt);
  expect((await store.view(ref)).receipt).toBe(receipt);
});
