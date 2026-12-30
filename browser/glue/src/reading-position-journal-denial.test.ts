import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { binding } from "./favorites-transport-fixture";
import { ref, assignment, entry } from "./reading-position-transport-fixture";
import { positionJournal } from "./reading-position-journal";
import { readingPositionStore } from "./reading-position-store";
import * as storage from "./storage";

const guard = () => {};
const interrupted = "Interrupted";
const denied = "Storage inaccessible";
let db: IDBDatabase;
let store: ReturnType<typeof readingPositionStore>;
let token: string;
let markers: Map<string, string>;
let blocked: boolean;
const record = (offset: number, revision = 0) => ({
  token,
  ref,
  offset,
  revision,
  guard,
});
const recover = (offset: number) => ({
  token,
  ref,
  current: () => offset,
  guard,
});
const open = () => positionJournal(binding, readingPositionStore(db, binding));

beforeEach(async () => {
  db = await storage.openStore("position-denial-" + crypto.randomUUID(), guard);
  store = readingPositionStore(db, binding);
  token = await store.enable(guard);
  markers = new Map();
  blocked = false;
  vi.stubGlobal("localStorage", {
    getItem(key: string) {
      if (blocked) throw Error(denied);
      return markers.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (blocked) throw Error(denied);
      markers.set(key, value);
    },
  });
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("fences an unreadable previously unconsumed marker after a newer durable movement, and recovers a genuinely later zero", async () => {
  const journal = open();
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(journal.record(record(0))).rejects.toThrow(interrupted);
  blocked = true;
  expect(await journal.record(record(2))).toBe(true);
  expect((await store.view(ref)).value).toBe(2);
  blocked = false;
  const reopened = open();
  expect(await reopened.recover(recover(0))).toBe(false);
  expect((await store.view(ref)).value).toBe(2);
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(reopened.record(record(0))).rejects.toThrow(interrupted);
  const stored = [...markers.entries()][0];
  if (!stored) throw Error("Missing marker");
  const [key, value] = stored;
  markers.set(
    key,
    JSON.stringify((JSON.parse(value) as unknown[]).slice(0, 5)),
  );
  expect(await open().recover(recover(0))).toBe(true);
  expect((await store.view(ref)).value).toBe(0);
  expect(await open().recover(recover(0))).toBe(false);
});

it("rejects an older staged movement when a sibling replaces it and the first tab loses storage access", async () => {
  const old = open();
  const sibling = open();
  const actual = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      await sibling.record(record(2));
      blocked = true;
      return actual(database, keys, change);
    },
  );
  expect(await old.record(record(0))).toBe(false);
  expect((await store.view(ref)).value).toBe(2);
});

it("fences a staged older movement even when a younger sibling cannot replace the synchronous marker", async () => {
  const old = open();
  const sibling = open();
  const actual = storage.commitRows;
  let accepted: boolean | undefined;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      blocked = true;
      accepted = await sibling.record(record(2));
      blocked = false;
      return actual(database, keys, change);
    },
  );
  expect(await old.record(record(0))).toBe(false);
  expect(accepted).toBe(true);
  expect(await open().recover(recover(0))).toBe(false);
  expect((await store.view(ref)).value).toBe(2);
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(old.record(record(1))).rejects.toThrow(interrupted);
  expect(await open().recover(recover(1))).toBe(true);
});

it("rejects an older unbacked CAS retry when a sibling durably accepts a newer backed movement", async () => {
  const old = open();
  const sibling = open();
  const actual = storage.commitRows;
  let accepted: boolean | undefined;
  blocked = true;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      blocked = false;
      accepted = await sibling.record(record(2));
      blocked = true;
      return actual(database, keys, change);
    },
  );
  expect(await old.record(record(0))).toBe(false);
  expect(accepted).toBe(true);
  expect((await store.view(ref)).value).toBe(2);
});

it("rejects an older unbacked CAS retry when a sibling durably accepts a newer unbacked movement", async () => {
  const old = open();
  const sibling = open();
  const actual = storage.commitRows;
  let accepted: boolean | undefined;
  blocked = true;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      accepted = await sibling.record(record(2));
      return actual(database, keys, change);
    },
  );
  expect(await old.record(record(0))).toBe(false);
  expect(accepted).toBe(true);
  expect((await store.view(ref)).value).toBe(2);
});

it("clears obsolete fencing when the prior unbacked movement receives its own immediate ACK", async () => {
  blocked = true;
  expect(await open().record(record(2))).toBe(true);
  await store.confirm(
    token,
    { ...assignment, offset: 2 },
    { ...entry, offset: 2 },
    guard,
  );
  blocked = false;
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(open().record(record(0, 1))).rejects.toThrow(interrupted);
  expect(await open().recover(recover(0))).toBe(true);
  expect(await store.pending(token, 1)).toEqual([
    { ...assignment, expected_revision: 1 },
  ]);
});

it("accepts a legacy marker when no newer unbacked fence exists and rejects a malformed witness", async () => {
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
  await expect(open().record(record(0))).rejects.toThrow(interrupted);
  const stored = [...markers.entries()][0];
  if (!stored) throw Error("Missing marker");
  const [key, value] = stored;
  const legacy = (JSON.parse(value) as unknown[]).slice(0, 4);
  markers.set(key, JSON.stringify([...legacy, "invalid"]));
  expect(await open().recover(recover(0))).toBe(false);
  markers.set(key, JSON.stringify([...legacy, null, "invalid"]));
  expect(await open().recover(recover(0))).toBe(false);
  markers.set(key, JSON.stringify(legacy));
  expect(await open().recover(recover(0))).toBe(true);
});

it("accepts a newer same-journal record made after an unbacked commit but before its promise resolves", async () => {
  const journal = open();
  const actual = storage.commitRows;
  let younger: Promise<boolean> | undefined;
  blocked = true;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      const result = await actual(database, keys, change);
      blocked = false;
      younger = journal.record(record(2));
      return result;
    },
  );
  expect(await journal.record(record(0))).toBe(true);
  expect(await younger).toBe(true);
  expect((await store.view(ref)).value).toBe(2);
});

it("recovers a younger interrupted marker staged before its own preceding unbacked commit reports completion", async () => {
  const journal = open();
  const actual = storage.commitRows;
  let younger: Promise<boolean> | undefined;
  blocked = true;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      const result = await actual(database, keys, change);
      blocked = false;
      vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(interrupted));
      younger = journal.record(record(0));
      return result;
    },
  );
  expect(await journal.record(record(2))).toBe(true);
  await expect(younger).rejects.toThrow(interrupted);
  expect(await open().recover(recover(0))).toBe(true);
  expect((await store.view(ref)).value).toBe(0);
});

it("rejects an older unbacked move when a sibling writes after its first exact checkpoint read", async () => {
  const older = open();
  const sibling = open();
  const actual = storage.readCheckpoint;
  let accepted: boolean | undefined;
  blocked = true;
  vi.spyOn(storage, "readCheckpoint").mockImplementationOnce(
    async (database, keys, ids) => {
      const result = await actual(database, keys, ids);
      blocked = false;
      accepted = await sibling.record(record(2));
      blocked = true;
      return result;
    },
  );
  expect(await older.record(record(0))).toBe(false);
  expect(accepted).toBe(true);
  expect((await store.view(ref)).value).toBe(2);
});

it("uses the previously known fence if a queued predecessor is superseded before its commit", async () => {
  const journal = open();
  blocked = true;
  expect(await journal.record(record(0))).toBe(true);
  const actual = storage.commitRows;
  let younger: Promise<boolean> | undefined;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      blocked = false;
      younger = journal.record(record(2));
      return actual(database, keys, change);
    },
  );
  expect(await journal.record(record(1))).toBe(false);
  expect(await younger).toBe(true);
  expect((await store.view(ref)).value).toBe(2);
});

it("does not confuse an anticipated own predecessor with a newer sibling fence", async () => {
  const journal = open();
  const sibling = open();
  const actual = storage.commitRows;
  let younger: Promise<boolean> | undefined;
  let siblingAccepted: boolean | undefined;
  blocked = true;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (database, keys, change) => {
      const result = await actual(database, keys, change);
      blocked = false;
      younger = journal.record(record(0));
      blocked = true;
      await sibling.recover(recover(2));
      siblingAccepted = await sibling.record(record(1));
      blocked = false;
      return result;
    },
  );
  expect(await journal.record(record(2))).toBe(true);
  expect(siblingAccepted).toBe(true);
  expect(await younger).toBe(false);
  expect(await open().recover(recover(0))).toBe(false);
  expect((await store.view(ref)).value).toBe(1);
});
