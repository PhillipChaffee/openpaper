import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { binding } from "./favorites-transport-fixture";
import { ref, assignment, entry } from "./reading-position-transport-fixture";
import { positionJournal } from "./reading-position-journal";
import { readingPositionStore } from "./reading-position-store";
import * as storage from "./storage";

const guard = () => {};
const interrupted = "Page closed";
const checkpoint = () => 0;
let db: IDBDatabase;
let store: ReturnType<typeof readingPositionStore>;
let journal: ReturnType<typeof positionJournal>;
let token: string;
let markers: Map<string, string>;
const capture = (offset = 0, revision = 0) => ({
  token,
  ref,
  offset,
  revision,
  guard,
});
const reopen = (current = checkpoint) => ({ token, ref, current, guard });
const restart = () =>
  positionJournal(binding, readingPositionStore(db, binding));

beforeEach(async () => {
  db = await storage.openStore(
    "position-journal-" + crypto.randomUUID(),
    guard,
  );
  store = readingPositionStore(db, binding);
  journal = positionJournal(binding, store);
  token = await store.enable(guard);
  markers = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => markers.get(key) ?? null,
    setItem: (key: string, value: string) => markers.set(key, value),
  });
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("backs up a deliberate zero before any await and recovers it once across repeated reloads", async () => {
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockRejectedValueOnce(Error(interrupted));
  expect(await journal.recover(reopen())).toBe(false);
  expect(await journal.recover({ ...reopen(), token: "invalid" })).toBe(false);
  expect(
    await journal.record({
      ...capture(),
      guard: () => {
        throw Error("Retired");
      },
    }),
  ).toBe(false);
  const moving = journal.record(capture());
  expect(markers.size).toBe(1);
  expect(writes).not.toHaveBeenCalled();
  await expect(moving).rejects.toThrow(interrupted);
  await journal.settled();
  expect(await store.pending(token, 1)).toEqual([]);
  expect(await restart().recover(reopen())).toBe(true);
  expect(await store.pending(token, 1)).toEqual([assignment]);
  const consumed = (await store.view(ref)).receipt;
  expect(await restart().recover(reopen())).toBe(false);
  await store.confirm(token, assignment, entry, guard);
  expect(await restart().recover(reopen())).toBe(false);
  expect(await store.pending(token, 1)).toEqual([]);
  expect((await store.view(ref)).receipt).toBe(consumed);
});

it("never replays an interrupted movement whose first receipt lost to new authority", async () => {
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(capture(2))).rejects.toThrow(interrupted);
  await store.observe(token, ref, entry, guard);
  expect(await restart().recover(reopen(() => 2))).toBe(false);
  expect(await store.view(ref)).toMatchObject({
    receipt: null,
    waiting: 0,
    value: 0,
  });
});

it("does not queue a previously consumed local marker after a newer observation", async () => {
  expect(await journal.record(capture())).toBe(true);
  await store.confirm(token, assignment, entry, guard);
  await store.observe(token, ref, { ...entry, revision: 2, offset: 2 }, guard);
  expect(await restart().recover(reopen())).toBe(false);
  expect(await store.view(ref)).toMatchObject({
    revision: 2,
    value: 2,
    waiting: 0,
  });
});

it("checks a fresh movement on the live transaction after a sibling replacement", async () => {
  const another = restart();
  const actual = storage.commitRows;
  let replacement: Promise<boolean> | undefined;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      replacement = another.record(capture(2));
      return actual(database, keys, change);
    },
  );
  expect(await journal.record(capture(1))).toBe(false);
  expect(await replacement).toBe(true);
  expect(await store.pending(token, 1)).toEqual([{ ...assignment, offset: 2 }]);
  expect(await restart().recover(reopen(() => 2))).toBe(false);
  expect(markers.size).toBe(1);
});

it("checks a recovered marker and the local checkpoint again after a view change", async () => {
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(capture(2))).rejects.toThrow(interrupted);
  expect(await restart().recover(reopen(() => 1))).toBe(false);
  let open = true;
  const actual = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      open = false;
      return actual(database, keys, change);
    },
  );
  expect(
    await restart().recover({
      ...reopen(() => 2),
      guard: () => {
        if (!open) throw Error("Closed");
      },
    }),
  ).toBe(false);
  expect(await store.pending(token, 1)).toEqual([]);
});

it("allows current() to flush a newer deliberate movement without recovering the older marker", async () => {
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(capture())).rejects.toThrow(interrupted);
  const next = restart();
  const current = () => {
    void next.record(capture(2));
    return 2;
  };
  expect(await next.recover(reopen(current))).toBe(false);
  await next.settled();
  expect(await store.pending(token, 1)).toEqual([{ ...assignment, offset: 2 }]);
});

it("isolates marker scope, token, item, generation, digest, and scalar count", async () => {
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(capture())).rejects.toThrow(interrupted);
  const other = positionJournal(
    { ...binding, device: binding.device.replace(/0$/u, "1") },
    store,
  );
  expect(await other.recover(reopen())).toBe(false);
  expect(
    await restart().recover({ ...reopen(), token: crypto.randomUUID() }),
  ).toBe(false);
  for (const foreign of [
    { ...ref, item: ref.item.replace(/0$/u, "1") },
    { ...ref, generation: ref.generation + 1 },
    { ...ref, digest: "ab".repeat(32) },
    { ...ref, length: ref.length + 1 },
  ])
    expect(await restart().recover({ ...reopen(), ref: foreign })).toBe(false);
  expect(await store.pending(token, 1)).toEqual([]);
});

it("fails closed on disabled and renewed enrollments even when interrupted markers remain", async () => {
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(capture())).rejects.toThrow(interrupted);
  await store.disable(token, guard);
  expect(await restart().recover(reopen())).toBe(false);
  const renewed = await store.enable(guard);
  expect(await restart().recover(reopen())).toBe(false);
  expect(await restart().recover({ ...reopen(), token: renewed })).toBe(false);
  expect(await store.pending(renewed, 1)).toEqual([]);
});

it("ignores corrupt synchronous markers and permits direct recording when storage denies access", async () => {
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(capture())).rejects.toThrow(interrupted);
  const key = [...markers.keys()][0];
  if (!key) throw Error("No backed up marker");
  const valid = markers.get(key) ?? "";
  for (const corrupt of [
    "{",
    "[]",
    " ".repeat(4097),
    valid + " ",
    JSON.stringify([key, "invalid", 0, 0]),
    JSON.stringify([key, crypto.randomUUID(), -1, 0]),
    JSON.stringify([key, crypto.randomUUID(), 0, ref.length]),
    JSON.stringify(["other", crypto.randomUUID(), 0, 0]),
  ]) {
    markers.set(key, corrupt);
    expect(await restart().recover(reopen())).toBe(false);
  }
  const denied = () => {
    throw Error("Denied");
  };
  vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
  expect(await restart().recover(reopen())).toBe(false);
  expect(await journal.record(capture(2))).toBe(true);
  expect(await store.pending(token, 1)).toEqual([{ ...assignment, offset: 2 }]);
});

it("does not poison the serial write boundary after persistence fails", async () => {
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error("Device full"));
  await expect(journal.record(capture())).rejects.toThrow("Device full");
  await journal.settled();
  expect(await journal.record(capture(2))).toBe(true);
  await journal.settled();
  expect(await store.pending(token, 1)).toEqual([{ ...assignment, offset: 2 }]);
});

it("accepts a fresh movement across the earlier successful own ACK and rejects stale recovery", async () => {
  expect(await journal.record(capture())).toBe(true);
  await store.confirm(token, assignment, entry, guard);
  expect(await journal.record(capture(2))).toBe(true);
  expect(await store.pending(token, 1)).toEqual([
    { ...assignment, expected_revision: 1, offset: 2 },
  ]);
  await store.confirm(
    token,
    { ...assignment, expected_revision: 1, offset: 2 },
    { ...entry, revision: 2, offset: 2 },
    guard,
  );
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(capture(1, 1))).rejects.toThrow(interrupted);
  expect(await restart().recover(reopen(() => 1))).toBe(false);
  expect(await store.pending(token, 1)).toEqual([]);
});

it("does not carry an old fresh movement across an unrelated observation or conflicting ACK", async () => {
  await store.move(token, ref, 0, guard);
  await store.confirm(token, assignment, { ...entry, offset: 2 }, guard);
  expect(await journal.record(capture(1))).toBe(false);
  await store.observe(token, ref, { ...entry, revision: 2, offset: 0 }, guard);
  expect(await journal.record(capture(1, 1))).toBe(false);
  expect(await store.pending(token, 1)).toEqual([]);
});

it("rechecks authority after a CAS collision during recovery", async () => {
  const actual = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(capture(2))).rejects.toThrow(interrupted);
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      await store.observe(token, ref, entry, guard);
      return actual(database, keys, change);
    },
  );
  expect(await restart().recover(reopen(() => 2))).toBe(false);
  expect(await store.view(ref)).toMatchObject({
    revision: 1,
    receipt: null,
    waiting: 0,
  });
});

it("keeps a new local movement after an ACK wins its first CAS attempt", async () => {
  expect(await journal.record(capture())).toBe(true);
  const actual = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      await store.confirm(token, assignment, entry, guard);
      return actual(database, keys, change);
    },
  );
  expect(await journal.record(capture(2))).toBe(true);
  expect(await store.pending(token, 1)).toEqual([
    { ...assignment, expected_revision: 1, offset: 2 },
  ]);
});

it("does not rebase a new local movement after newer authority supersedes a successful ACK", async () => {
  expect(await journal.record(capture())).toBe(true);
  await store.confirm(token, assignment, entry, guard);
  await store.observe(token, ref, { ...entry, revision: 2, offset: 2 }, guard);
  expect(await journal.record(capture(1, 1))).toBe(false);
  expect(await store.pending(token, 1)).toEqual([]);
});

it("keeps only the latest synchronous marker even when both writes are queued", async () => {
  const first = journal.record(capture());
  const latest = journal.record(capture(2));
  expect(markers.size).toBe(1);
  expect(await first).toBe(false);
  expect(await latest).toBe(true);
  expect(await store.pending(token, 1)).toEqual([{ ...assignment, offset: 2 }]);
});

it("does not recover an older marker when current flushes a fresh movement with denied staging", async () => {
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(capture())).rejects.toThrow(interrupted);
  vi.spyOn(localStorage, "setItem").mockImplementation(() => {
    throw Error("Denied");
  });
  const next = restart();
  const current = () => {
    void next.record(capture());
    return 0;
  };
  expect(await next.recover(reopen(current))).toBe(false);
  await next.settled();
  expect(await store.pending(token, 1)).toEqual([assignment]);
  expect(await next.record(capture(2))).toBe(true);
  expect(await next.recover(reopen())).toBe(false);
  expect((await store.view(ref)).value).toBe(2);
});
