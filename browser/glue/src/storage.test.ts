import "fake-indexeddb/auto";

import { expect, it, vi } from "vitest";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { openStore, commitRows, readRow, readCheckpoint } from "./storage";
import {
  bootOffline,
  applyEdit,
  applyPage,
  capture,
  initializeStore,
  storageCapability,
  selectReplica,
} from "./web";
import { initializeWire, decodeFrame } from "./worker/index";

import { loadWireBinary } from "../../../tests/contracts/wasm-wire.mjs";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
await initializeStore({ module_or_path: browserStoreBinary() });
await initializeWire({ module_or_path: loadWireBinary() });
const fixture = new TextDecoder()
  .decode(readFixture("../fixtures/wire/valid.ndjson"))
  .trim()
  .split("\n");
const bytes = (text: string) => new TextEncoder().encode(text);

it("commits and reopens a scoped generation, aborting incomplete writes", async () => {
  const db = await openStore("transactions", () => {});
  const scope = ["a"];
  const commit = (expected: number, rows: [string, unknown][]) =>
    commitRows(db, scope, { expected, rows });
  expect((await commit(0, [["x", 1]])).revision).toBe(1);
  await expect(commit(0, [])).rejects.toThrow("generation changed");
  await expect(commit(-1, [])).rejects.toThrow("Invalid");
  await expect(
    commit(1, [
      ["x", 2],
      ["bad", () => 0],
    ]),
  ).rejects.toThrow();
  expect(await readRow(db, scope, "x")).toBe(1);
  expect(await readCheckpoint(db, scope, ["x"])).toEqual({
    generation: 1,
    values: [1],
  });
  db.close();
});

const frames = fixture.map((text) => ({
  text,
  payload: decodeFrame(bytes(text))?.payload,
}));
const op = frames.map((f) => f.payload).find((p) => p && "Mutation" in p);
const begin = frames.find(
  (f) =>
    f.payload &&
    "Capture" in f.payload &&
    typeof f.payload.Capture === "object" &&
    "Begin" in f.payload.Capture,
);
const changes = frames.find((f) => f.payload && "Changes" in f.payload);
if (
  !op ||
  !("Mutation" in op) ||
  !begin?.payload ||
  !("Capture" in begin.payload) ||
  !("Begin" in begin.payload.Capture) ||
  !changes
)
  throw new Error("Missing fixtures");
const m = op.Mutation;
if (m.command.command !== "Add") throw new Error("Expected Add");
const id = m.identity,
  library = id.destination.library;
const binding = {
  local: library,
  remote: id.destination,
  epoch: id.epoch,
  incarnation: id.incarnation,
  device: id.device,
  last_sequence: 0,
};
const command = { library, binding, identity: id, command: m.command };
const item = m.command.item;
const captureManifest = begin.payload.Capture.Begin;
it("restores exact operation receipts, binds cursor publication and freezes capture destinations", async () => {
  const db = await openStore("commands", () => {});
  expect((await applyEdit(db, command)).replay).toBe(false);
  expect(
    (
      await applyEdit(db, {
        ...command,
        binding: { ...binding, last_sequence: 1 },
      })
    ).replay,
  ).toBe(true);
  const page = { binding, expectedCursor: null, frame: bytes(changes.text) };
  expect((await applyPage(db, page)).revision).toBe(1);
  await expect(applyPage(db, page)).rejects.toThrow("Cursor changed");
  const local = await openStore("inbox", () => {});
  const input = {
    destination: captureManifest.destination,
    begin: bytes(begin.text),
    item: item,
    blobs: [new Blob(["abc"])],
  };
  const saved = await capture(local, input);
  expect(saved.receipt).toBeDefined();
  expect((await capture(local, input)).hash).toBe(saved.hash);
  await expect(
    capture(local, { ...input, begin: bytes(begin.text + " ") }),
  ).rejects.toThrow("different request");
  const remote = { Connected: id.destination };
  const manifest = { ...captureManifest, destination: remote };
  const remoteInput = {
    ...input,
    destination: remote,
    begin: bytes(
      JSON.stringify({
        version: "v1",
        payload: { Capture: { Begin: manifest } },
      }),
    ),
  };
  const queued = await capture(db, remoteInput);
  expect(queued.status).toBe("queued");
  await expect(capture(local, remoteInput)).rejects.toMatchObject({
    name: "ConstraintError",
  });
  await expect(capture(db, input)).rejects.toThrow();
  const localCommand = {
    ...command,
    library,
    binding: null,
    identity: null,
    command: { command: "Reorder" as const, items: [input.item] },
  };
  expect((await applyEdit(local, localCommand)).replay).toBe(false);
  local.close();
  db.close();
});

it("reopens only a connected replica owned by the selected destination", async () => {
  const db = await openStore("selected-replica", () => {});
  try {
    const select = (remote = binding.remote) =>
      selectReplica(db, { local: library, destination: remote }, id.operation);
    await expect(select()).rejects.toThrow("No connected replica");
    await applyEdit(db, command);
    const active = await select();
    expect(active.binding).toEqual({ ...binding, last_sequence: 1 });
    expect(active.pending).toMatchObject({ destination: binding.remote });
    for (const field of ["server", "account", "library"] as const) {
      const value = field + ":22222222-2222-4222-8222-222222222222";
      await expect(
        select({ ...binding.remote, [field]: value }),
      ).rejects.toThrow("selected destination");
    }
    expect((await select()).pending).toEqual(active.pending);
  } finally {
    db.close();
  }
});

it("snapshots caller-owned edit, page and capture inputs at entry", async () => {
  const db = await openStore("frozen-inputs", () => {});
  const edit = structuredClone(command);
  const pendingEdit = applyEdit(db, edit);
  edit.identity.operation = "invalid";
  edit.binding.remote.server = "invalid";
  expect((await pendingEdit).replay).toBe(false);
  expect(
    await readRow(db, ["library", library], "outbox/" + id.operation),
  ).toMatchObject({
    destination: id.destination,
  });
  const page = {
    binding: structuredClone(binding),
    expectedCursor: null,
    frame: bytes(changes.text),
  };
  const pendingPage = applyPage(db, page);
  page.binding.remote.library = "invalid";
  page.frame.fill(0);
  expect((await pendingPage).revision).toBe(1);
  db.close();

  const inbox = await openStore("frozen-capture", () => {});
  const destination = { Local: library };
  const input = {
    destination,
    begin: bytes(begin.text),
    item,
    blobs: [new Blob(["abc"])],
  };
  const pendingCapture = capture(inbox, input);
  destination.Local = "invalid";
  input.begin.fill(0);
  input.blobs.length = 0;
  expect((await pendingCapture).status).toBe("local-intake");
  expect(await readRow(inbox, ["library", library], "state")).toBeDefined();
  inbox.close();
});

it("rejects undeclared lengths before reading and hashes bounded slices", async () => {
  const db = await openStore("capture-chunks", () => {});
  const manifest = structuredClone(captureManifest);
  manifest.payload.chunk_size = 2;
  const input = {
    destination: manifest.destination,
    item,
    begin: bytes(
      JSON.stringify({
        version: "v1",
        payload: { Capture: { Begin: manifest } },
      }),
    ),
    blobs: [new Blob(["abcd"])],
  };
  const reads = vi.spyOn(Blob.prototype, "arrayBuffer");
  try {
    await expect(capture(db, input)).rejects.toThrow("length");
    expect(reads).not.toHaveBeenCalled();
    input.blobs = [new Blob(["abc"])];
    expect((await capture(db, input)).status).toBe("local-intake");
    expect(reads.mock.contexts).toMatchObject([{ size: 2 }, { size: 1 }]);
  } finally {
    reads.mockRestore();
    db.close();
  }
});

it("reports browser retention grants and the local-only data risk", async () => {
  expect((await storageCapability({})).persistent).toBe(false);
  expect(
    (await storageCapability({ persist: () => Promise.resolve(true) }))
      .persistent,
  ).toBe(true);
});

it("closes an older connection for upgrade and reports an incompatible version", async () => {
  const db = await openStore("upgrade", () => {});
  await commitRows(db, ["u"], { expected: 0, rows: [["pending", true]] });
  const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
    const change = indexedDB.open("upgrade", 2);
    change.onsuccess = () => {
      resolve(change.result);
    };
    change.onerror = () => {
      reject(new Error("Upgrade failed"));
    };
  });
  expect(await readRow(upgraded, ["u"], "pending")).toBe(true);
  await expect(openStore("upgrade", () => {})).rejects.toThrow();
  upgraded.close();
});

it("propagates aborted read and write transactions", async () => {
  const db = await openStore("abort", () => {});
  const transactions: IDBTransaction[] = [];
  const interrupted = {
    transaction: (names: string | string[], mode?: IDBTransactionMode) => {
      const tx = db.transaction(names, mode);
      transactions.push(tx);
      queueMicrotask(() => {
        tx.abort();
      });
      return tx;
    },
  } as IDBDatabase;
  await expect(readRow(interrupted, ["a"], "x")).rejects.toThrow("aborted");
  await expect(readCheckpoint(interrupted, ["a"], ["x"])).rejects.toThrow(
    "aborted",
  );
  await expect(
    commitRows(interrupted, ["a"], { expected: 0, rows: [] }),
  ).rejects.toThrow("aborted");
  expect(transactions).toHaveLength(3);
  db.close();
});

it("boots the browser store and reports storage persistence through the reader control", async () => {
  const output = { value: "" };
  const button = { onclick: async () => {} };
  const select = vi.fn<(key: string) => object | null>().mockReturnValue(null);
  vi.stubGlobal("document", { querySelector: select });
  vi.stubGlobal("navigator", {
    storage: { persist: () => Promise.resolve(true) },
    serviceWorker: { register: () => Promise.resolve() },
  });
  try {
    await expect(bootOffline()).rejects.toThrow("Missing storage controls");
    select.mockImplementation((key) =>
      key === "#storage-status" ? output : button,
    );
    await bootOffline();
    await button.onclick();
    expect(output.value).toContain("Persistent storage granted");
  } finally {
    vi.unstubAllGlobals();
  }
});

const confirmed = [
  "confirmed",
  library,
  id.destination.server,
  id.destination.account,
  id.destination.library,
  id.epoch,
  id.device,
  id.incarnation,
];
const checkpoint = (db: IDBDatabase) =>
  readCheckpoint(db, confirmed, ["state", "cursor"]);
const openReplica = (name: string) => openStore(name, () => {});

function changePage(
  expectedCursor: string | null,
  cursor: string,
  highWater: number,
  positions: number[],
) {
  const payload = changes?.payload;
  if (!payload || !("Changes" in payload))
    throw new Error("Missing change page");
  const batch = payload.Changes;
  const [record] = batch.changes;
  if (!record) throw new Error("Missing change record");
  const records = positions.map((position) => {
    const suffix =
      "550e8400-e29b-41d4-a716-" + String(position).padStart(12, "0");
    return {
      ...record,
      position,
      outcome: { ...record.outcome, operation: "operation:" + suffix },
      effect: { command: "Add", item: "item:" + suffix },
    };
  });
  const page = { ...batch, cursor, high_water: highWater, changes: records };
  return {
    binding,
    expectedCursor,
    frame: bytes(JSON.stringify({ version: "v1", payload: { Changes: page } })),
  };
}

it.each([
  { name: "initial gap", start: false, positions: [2], high: 4 },
  { name: "interior gap", start: true, positions: [2, 4], high: 4 },
  { name: "gap after reopen", start: true, positions: [3], high: 4 },
  { name: "premature empty", start: true, positions: [], high: 4 },
  { name: "shrinking boundary", start: true, positions: [2], high: 3 },
  { name: "growing boundary", start: true, positions: [2], high: 5 },
])(
  "preserves the durable checkpoint on $name",
  async ({ name, start, positions, high }) => {
    let db = await openReplica(name);
    try {
      if (start) await applyPage(db, changePage(null, "first", 4, [1]));
      const before = await checkpoint(db);
      db.close();
      db = await openReplica(name);
      await expect(
        applyPage(
          db,
          changePage(start ? "first" : null, "bad", high, positions),
        ),
      ).rejects.toBeDefined();
      db.close();
      db = await openReplica(name);
      expect(await checkpoint(db)).toEqual(before);
    } finally {
      db.close();
    }
  },
);

it("commits contiguous pages and advances only the cursor at the boundary", async () => {
  const db = await openReplica("contiguous changes");
  try {
    await applyPage(db, changePage(null, "first", 3, [1]));
    await applyPage(db, changePage("first", "second", 3, [2, 3]));
    const saved = await checkpoint(db);
    expect(saved).toMatchObject({
      generation: 2,
      values: [{ position: 3 }, "second"],
    });
    await applyPage(db, changePage("second", "empty", 3, []));
    expect(await checkpoint(db)).toEqual({
      generation: 3,
      values: [saved.values[0], "empty"],
    });
    await applyPage(db, changePage("empty", "later", 4, [4]));
    expect(await checkpoint(db)).toMatchObject({
      generation: 4,
      values: [{ position: 4 }, "later"],
    });
  } finally {
    db.close();
  }
});
