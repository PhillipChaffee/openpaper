import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { downloadArticle } from "./folder-outbox-test-fixture";
import { initializeStore, selectReplica } from "./web";
import { createReplicaFolder } from "./account-actions";
import {
  confirmArchive,
  stageArchive,
  readPendingArchive,
} from "./archive-outbox";
import {
  confirmFolder,
  readPendingFolder,
  type PendingFolder,
  type FolderOutcome,
} from "./folder-outbox";
import * as storage from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const invalidStored = "Invalid stored";
const id = "550e8400-e29b-41d4-a716-446655440000";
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
const scope = ["library", binding.local],
  guard = () => {};
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const key = (operation: string) => "outbox/" + operation;
let db: IDBDatabase;
const read = () => readPendingFolder(db, binding, guard);
const confirm = (operation: string, replyBytes: Uint8Array) =>
  confirmFolder(db, binding, { operation, replyBytes, guard });

/** Stage a legacy CreateFolder with deterministic UUID order.
 * @param index - Numeric tail of the operation UUID.
 * @returns Authored operation.
 */
async function folder(index: number) {
  const selected = await selectReplica(
    db,
    { local: binding.local, destination: binding.remote },
    "",
  );
  const suffix = String(index).padStart(12, "0");
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(
    `550e8400-e29b-41d4-a716-${suffix}`,
  );
  return createReplicaFolder(db, selected);
}

/** Construct a service-shaped terminal reply from a real Wasm-authored frame.
 * @param pending - The operation and original submitted bytes.
 * @param result - Selected service result.
 * @returns Response body.
 */
function outcome(
  pending: Pick<PendingFolder, "operation" | "bytes">,
  result: unknown = "Accepted",
) {
  const frame = JSON.parse(new TextDecoder().decode(pending.bytes)) as {
    payload: { Mutation: { payload_hash: string } };
  };
  return bytes({
    operation: pending.operation,
    payload_hash: frame.payload.Mutation.payload_hash,
    result,
  });
}

/** Read an eligible pending operation or fail the fixture.
 * @returns Verified folder.
 */
async function pending() {
  const live = await read();
  if (!live) throw Error("Expected a pending folder");
  return live;
}

beforeEach(async () => {
  db = await storage.openStore("folder-" + crypto.randomUUID(), guard);
  await storage.commitRows(db, scope, {
    expected: 0,
    rows: [["binding", JSON.stringify(binding)]],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

it("orders across key pages, preserves original retry bytes after reopen, and retains the authoring receipt", async () => {
  await expect(read()).resolves.toBeUndefined();
  const first = await folder(99);
  for (let i = 1; i <= 16; i++) await folder(i);
  const head = await pending();
  expect(head.operation).toBe(first);
  expect(head.sequence).toBe(1);
  expect(head.folder).toMatch(/^folder:/u);
  const original = head.bytes.slice();
  head.bytes.fill(0);
  const name = db.name;
  db.close();
  db = await storage.openStore(name, guard);
  const recovered = await pending();
  expect(recovered.bytes).toEqual(original);
  const checkpoint = await storage.readCheckpoint(db, scope, [
    "binding",
    "state",
    "receipt/" + first,
  ]);
  await expect(confirm("another", outcome(recovered))).rejects.toThrow();
  const terminal: FolderOutcome = await confirm(
    first,
    outcome(recovered, "NoOp"),
  );
  expect(terminal).toBe("NoOp");
  expect(
    (
      await storage.readCheckpoint(db, scope, [
        "binding",
        "state",
        "receipt/" + first,
      ])
    ).values,
  ).toEqual(checkpoint.values);
  expect(await storage.readRow(db, scope, key(first))).toBeUndefined();
  expect((await pending()).sequence).toBe(2);
  await expect(confirm(first, outcome(recovered))).rejects.toThrow();
});

it("requires a contiguous pending suffix up to the current device allocation", async () => {
  await folder(3);
  const missing = await folder(2);
  await folder(1);
  await storage.commitRows(db, scope, {
    expected: 4,
    rows: [],
    remove: [key(missing)],
  });
  await expect(read()).rejects.toThrow("sequence gap");
});

it("retains a row and receipt on an ambiguous reply or stale caller", async () => {
  const op = await folder(4);
  const head = await pending();
  for (const invalid of [
    bytes({}),
    bytes({ result: "Accepted" }),
    outcome(head, { PermanentRejection: "InvalidState" }),
    new Uint8Array(4097),
  ])
    await expect(confirm(op, invalid)).rejects.toBeDefined();
  const changed = {
    ...binding,
    remote: { ...binding.remote, account: "other" },
  };
  await expect(readPendingFolder(db, changed, guard)).rejects.toThrow(
    "selection changed",
  );
  const real = storage.commitRows;
  const rejected = () => {
    throw Error("View retired");
  };
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    (store, where, write) => real(store, where, { ...write, guard: rejected }),
  );
  await expect(confirm(op, outcome(head))).rejects.toThrow("retired");
  await expect(read()).resolves.toEqual(head);
});

it("never removes a replacement or a concurrent later edit", async () => {
  const op = await folder(4);
  const head = await pending();
  const real = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (store, where, write) => {
      await folder(5);
      return real(store, where, write);
    },
  );
  await expect(confirm(op, outcome(head))).rejects.toThrow(
    "generation changed",
  );
  await expect(read()).resolves.toEqual(head);
  const second = await storage.openStore(db.name, guard);
  try {
    const action = { operation: op, replyBytes: outcome(head), guard };
    const both = await Promise.allSettled([
      confirmFolder(db, binding, action),
      confirmFolder(second, binding, action),
    ]);
    expect(both.filter((result) => result.status === "fulfilled")).toHaveLength(
      1,
    );
    expect((await pending()).sequence).toBe(2);
  } finally {
    second.close();
  }
});

it("refuses to transmit after a changed hash or missing receipt even when a later folder is intact", async () => {
  const op = await folder(3);
  await folder(2);
  const entry = (await storage.readRow(db, scope, key(op))) as {
    bytes: Uint8Array;
    hash: string;
    destination: typeof binding.remote;
  };
  const write = async (rows: [string, unknown][], remove: string[] = []) => {
    const { generation } = await storage.readCheckpoint(db, scope, []);
    return storage.commitRows(db, scope, {
      expected: generation,
      rows,
      remove,
    });
  };
  for (const broken of [
    { ...entry, hash: "bad" },
    { ...entry, bytes: new Uint8Array() },
    { ...entry, destination: { ...binding.remote, library: "other" } },
  ]) {
    await write([[key(op), broken]]);
    await expect(read()).rejects.toBeDefined();
  }
  await write([[key(op), entry]], ["receipt/" + op]);
  await expect(read()).rejects.toThrow(invalidStored);
});

it("defers to an earlier pending archive and can recover a later folder after archive acknowledgement", async () => {
  const item = await downloadArticle(db, binding);
  const archive = await stageArchive(db, binding, {
    item,
    target: "Archived",
    guard,
  });
  const op = await folder(10);
  await expect(read()).resolves.toBeUndefined();
  await expect(readPendingArchive(db, binding, guard)).resolves.toEqual(
    archive,
  );
  const wrapper = JSON.parse(new TextDecoder().decode(archive.bytes)) as {
    frame: string;
  };
  const raw = new TextEncoder().encode(wrapper.frame);
  await confirmArchive(db, binding, {
    operation: archive.operation,
    replyBytes: outcome({ operation: archive.operation, bytes: raw }),
    guard,
  });
  expect((await pending()).operation).toBe(op);
  const head = await pending();
  await confirm(op, outcome(head));
  await expect(
    stageArchive(db, binding, { item, target: "Archived", guard }),
  ).resolves.toMatchObject({ sequence: 3 });
});

it("rejects an invalid outbox key or aborted key scan", async () => {
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementation((stores, ...options) => {
    const tx = transaction(stores, ...options);
    if (stores === "rows")
      queueMicrotask(() => {
        tx.abort();
      });
    return tx;
  });
  await expect(read()).rejects.toThrow();
  vi.restoreAllMocks();
  await storage.commitRows(db, [...scope, "outbox/x"], {
    expected: 0,
    rows: [["unexpected", true]],
  });
  await expect(read()).rejects.toThrow(invalidStored);
});

it("rejects replacement of the library snapshot between scanning keys and reading receipts", async () => {
  await folder(1);
  const actual = storage.readCheckpoint;
  vi.spyOn(storage, "readCheckpoint").mockImplementation(
    async (store, where, keys) => {
      if (keys.some((k) => k.startsWith("outbox/")))
        await storage.commitRows(store, where, { expected: 2, rows: [] });
      return actual(store, where, keys);
    },
  );
  await expect(read()).rejects.toThrow("pending library edit changed");
});

it("rejects revisions outside the Wasm u64 range", async () => {
  const operation = await folder(1);
  for (const name of ["state", "receipt/" + operation]) {
    const checkpoint = await storage.readCheckpoint(db, scope, [name]);
    const original = checkpoint.values[0] as {
      revision: bigint;
      bytes: Uint8Array;
    };
    const revision = original.revision + (1n << 64n);
    await storage.commitRows(db, scope, {
      expected: checkpoint.generation,
      rows: [[name, { ...original, revision }]],
    });
    await expect(read()).rejects.toThrow(invalidStored);
    await storage.commitRows(db, scope, {
      expected: checkpoint.generation + 1,
      rows: [[name, original]],
    });
  }
});
