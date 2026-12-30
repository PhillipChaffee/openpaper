import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { applyResourcePage, initializeStore, selectReplica } from "./web";
import { createReplicaFolder } from "./account-actions";
import { confirmedScope } from "./confirmed";
import { commitRows, openStore, readCheckpoint, readRow } from "./storage";
import {
  confirmArchive,
  readPendingArchive,
  stageArchive,
  type PendingArchive,
  type ArchiveTarget,
  type ArchiveOutcome,
} from "./archive-outbox";
import * as storage from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const id = "550e8400-e29b-41d4-a716-446655440000";
const item = "item:" + id;
const binding = {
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
const source = new TextDecoder()
  .decode(readFixture("../fixtures/wire/valid.ndjson"))
  .split("\n")
  .find((line) => line.includes('"Changes"'));
if (!source) throw Error("Missing fixture");
const record = (
  JSON.parse(source) as { payload: { Changes: { changes: unknown[] } } }
).payload.Changes.changes[0];
const page = {
  version: 2,
  destination: binding.remote,
  epoch: binding.epoch,
  stream: "test",
  cursor: "first",
  start: 0,
  high_water: 2,
  events: [
    {
      position: 1,
      action: "put",
      id: item,
      kind: "items",
      generation: 1,
      body: { id: item, text: "Synthetic article" },
    },
    { position: 2, action: "typed", record },
  ],
};
const existing = "existing library edit";
const scope = ["library", binding.local];
const resources = ["resources-v2", ...confirmedScope(binding)];
let db: IDBDatabase;
const guard = () => {};
const stage = (target: ArchiveTarget = "Archived") =>
  stageArchive(db, binding, { item, target, guard });
const read = () => readPendingArchive(db, binding, guard);
const settle = (operation: string, replyBytes: Uint8Array) =>
  confirmArchive(db, binding, { operation, replyBytes, guard });
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const outbox = (op: string) => "outbox/" + op;
const receipt = (op: string) => "receipt/" + op;

/** Prepare the service receipt for this exact synthetic frame.
 * @param pending - Frozen verified operation.
 * @param result - Terminal result.
 * @returns Reply bytes.
 */
function reply(pending: PendingArchive, result: unknown = "Accepted") {
  const wrapper = JSON.parse(new TextDecoder().decode(pending.bytes)) as {
    frame: string;
  };
  const mutation = (
    JSON.parse(wrapper.frame) as {
      payload: { Mutation: { payload_hash: string } };
    }
  ).payload.Mutation;
  return bytes({
    operation: pending.operation,
    payload_hash: mutation.payload_hash,
    result,
  });
}

beforeEach(async () => {
  db = await openStore("archive-" + crypto.randomUUID(), guard);
  await commitRows(db, scope, {
    expected: 0,
    rows: [["binding", JSON.stringify(binding)]],
  });
  await applyResourcePage(db, {
    binding,
    expectedGeneration: 0,
    expectedCursor: null,
    frame: bytes(page),
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

it("preserves the original Trash target and frozen bytes across a database reopen", async () => {
  const pending = await stage("Trashed");
  const name = db.name;
  db.close();
  db = await openStore(name, guard);
  expect(await read()).toEqual(pending);
  expect(pending.target).toBe("Trashed");
  await expect(stage("Inbox")).rejects.toThrow(existing);
  expect(await read()).toEqual(pending);
});

it("reopens the exact archive and confirms only its outbox row after another library edit", async () => {
  expect(await read()).toBeUndefined();
  const first = await stage();
  const expected = first.bytes.slice();
  first.bytes.fill(0);
  const name = db.name;
  db.close();
  db = await openStore(name, guard);
  const reopened = await read();
  expect(reopened?.bytes).toEqual(expected);
  expect(reopened?.sequence).toBe(1);
  if (!reopened) throw Error("Expected saved request");
  await expect(stage("Inbox")).rejects.toThrow(existing);
  const selected = await selectReplica(
    db,
    { local: binding.local, destination: binding.remote },
    "",
  );
  const folder = await createReplicaFolder(db, selected);
  const queued = await readRow(db, scope, outbox(folder));
  await expect(settle("another", reply(reopened))).rejects.toThrow();
  expect(await read()).toEqual(reopened);
  const outcome: ArchiveOutcome = await settle(
    first.operation,
    reply(reopened),
  );
  expect(outcome).toBe("Accepted");
  expect(await read()).toBeUndefined();
  expect(await readRow(db, scope, outbox(first.operation))).toBeUndefined();
  expect(await readRow(db, scope, receipt(first.operation))).toBeDefined();
  expect(queued).toBeDefined();
  expect(await readRow(db, scope, outbox(folder))).toEqual(queued);
  await expect(stage()).rejects.toThrow(existing);
});

it("advances the one live device sequence through a rejection and restore", async () => {
  const first = await stage();
  await expect(
    settle(first.operation, reply(first, { PermanentRejection: "Deleted" })),
  ).resolves.toBe("RejectedDeleted");
  const second = await stage("Inbox");
  expect(second.sequence).toBe(2);
  await expect(settle(second.operation, reply(second, "NoOp"))).resolves.toBe(
    "NoOp",
  );
  await expect(read()).resolves.toBeUndefined();
});

it("keeps a pending request on a damaged receipt, stale selection, or invalid HTTP body", async () => {
  const pending = await stage();
  const confirm = (replyBytes: Uint8Array) =>
    confirmArchive(db, binding, {
      operation: pending.operation,
      replyBytes,
      guard,
    });
  for (const invalid of [
    bytes({}),
    new Uint8Array(4097),
    reply(pending, "Unknown"),
  ])
    await expect(confirm(invalid)).rejects.toBeDefined();
  const live = {
    ...binding,
    device: "device:550e8400-e29b-41d4-a716-446655440001",
  };
  await expect(readPendingArchive(db, live, guard)).rejects.toThrow(
    "selection changed",
  );
  await expect(read()).resolves.toEqual(pending);
  await commitRows(db, scope, {
    expected: 2,
    rows: [],
    remove: [receipt(pending.operation)],
  });
  await expect(read()).rejects.toThrow("Invalid pending");
  await expect(confirm(reply(pending))).rejects.toThrow("Invalid pending");
  expect(await readRow(db, scope, "pending-archive")).toBeDefined();
  expect(await readRow(db, scope, outbox(pending.operation))).toBeDefined();
});

it("serializes competing stage attempts without assigning two sequences", async () => {
  const attempts = await Promise.allSettled([stage(), stage("Inbox")]);
  expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(
    1,
  );
  expect((await read())?.sequence).toBe(1);
});

it("rejects resource or library changes between preparation and the commit", async () => {
  const real = storage.commitRows;
  for (const changed of [scope, resources]) {
    vi.spyOn(storage, "commitRows").mockImplementationOnce(
      async (store, where, change) => {
        const old = await readCheckpoint(store, changed, []);
        await real(store, changed, { expected: old.generation, rows: [] });
        return real(store, where, change);
      },
    );
    await expect(stage()).rejects.toThrow("generation changed");
    await expect(read()).resolves.toBeUndefined();
    vi.restoreAllMocks();
  }
});

it("keeps earlier receipts and checks the live guard inside the write transaction", async () => {
  const old = "11111111-1111-4111-8111-111111111111";
  await commitRows(db, scope, {
    expected: 1,
    rows: [[receipt("operation:" + old), true]],
  });
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(old);
  await expect(stage()).rejects.toThrow(existing);
  await expect(read()).resolves.toBeUndefined();
  const real = storage.commitRows;
  let current = true;
  const live = () => {
    if (!current) throw Error("retired view");
  };
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    (store, where, change) => {
      current = false;
      return real(store, where, change);
    },
  );
  await expect(
    stageArchive(db, binding, { item, target: "Inbox", guard: live }),
  ).rejects.toThrow("retired view");
  await expect(read()).resolves.toBeUndefined();
  expect(await readRow(db, scope, receipt("operation:" + old))).toBe(true);
});

it("rejects changed frozen bytes, destination, and digest without clearing the operation", async () => {
  const pending = await stage();
  const key = outbox(pending.operation);
  const raw = (await readRow(db, scope, key)) as {
    bytes: Uint8Array;
    destination: typeof binding.remote;
    hash: string;
  };
  for (const row of [
    { ...raw, bytes: new Uint8Array() },
    { ...raw, destination: { ...binding.remote, account: "another" } },
    { ...raw, hash: "bad" },
  ]) {
    const current = await readCheckpoint(db, scope, []);
    await commitRows(db, scope, {
      expected: current.generation,
      rows: [[key, row]],
    });
    await expect(read()).rejects.toBeDefined();
    await expect(
      settle(pending.operation, reply(pending)),
    ).rejects.toBeDefined();
    expect(await readRow(db, scope, "pending-archive")).toBeDefined();
  }
});

it("checks the view again when an asynchronous pending read finishes", async () => {
  const pending = await stage();
  const active = structuredClone(binding);
  const reading = readPendingArchive(db, active, guard);
  active.remote.account = "different";
  await expect(reading).rejects.toThrow("selection changed");
  const real = storage.commitRows;
  let current = true;
  const live = () => {
    if (!current) throw Error("retired");
  };
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    (store, where, change) => {
      current = false;
      return real(store, where, change);
    },
  );
  await expect(
    confirmArchive(db, binding, {
      operation: pending.operation,
      replyBytes: reply(pending),
      guard: live,
    }),
  ).rejects.toThrow("retired");
  await expect(read()).resolves.toEqual(pending);
});
