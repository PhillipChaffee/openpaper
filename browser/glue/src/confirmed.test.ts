import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { loadWireBinary } from "../../../tests/contracts/wasm-wire.mjs";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { decodeFrame, initializeWire } from "./worker/index";
import {
  applyPage,
  applyResourcePage,
  initializeStore,
  readResources,
} from "./web";
import { confirmedScope } from "./confirmed";
import { commitRows, openStore, readCheckpoint } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
await initializeWire({ module_or_path: loadWireBinary() });
const bytes = (text: string) => new TextEncoder().encode(text);
const frames = new TextDecoder()
  .decode(readFixture("../fixtures/wire/valid.ndjson"))
  .trim()
  .split("\n")
  .map((line) => decodeFrame(bytes(line))?.payload);
const changes = frames.find((p) => p && "Changes" in p);
const op = frames.find((p) => p && "Mutation" in p);
if (!op || !("Mutation" in op)) throw new Error("Missing mutation");
const id = op.Mutation.identity;
const binding = {
  local: id.destination.library,
  remote: id.destination,
  epoch: id.epoch,
  incarnation: id.incarnation,
  device: id.device,
  last_sequence: 0,
};
const checkpoint = (db: IDBDatabase) =>
  readCheckpoint(db, confirmedScope(binding), ["state", "cursor"]);
const openReplica = (name: string) => openStore(name, () => {});

/**
 * Construct a page with independent record positions and a fixed boundary.
 * @param expectedCursor - Previously saved cursor.
 * @param cursor - Next cursor offered by the server.
 * @param page - Snapshot boundary and ordered positions.
 * @returns A proposed transition through the public browser adapter.
 */
function changePage(
  expectedCursor: string | null,
  cursor: string,
  page: [highWater: number, positions: number[]],
) {
  const [highWater, positions] = page;
  if (!changes || !("Changes" in changes))
    throw new Error("Missing change page");
  const batch = changes.Changes;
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
  const next = { ...batch, cursor, high_water: highWater, changes: records };
  return {
    binding,
    expectedCursor,
    frame: bytes(JSON.stringify({ version: "v1", payload: { Changes: next } })),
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
      if (start) await applyPage(db, changePage(null, "first", [4, [1]]));
      const before = await checkpoint(db);
      db.close();
      db = await openReplica(name);
      await expect(
        applyPage(
          db,
          changePage(start ? "first" : null, "bad", [high, positions]),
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
    await applyPage(db, changePage(null, "first", [3, [1]]));
    await applyPage(db, changePage("first", "second", [3, [2, 3]]));
    const saved = await checkpoint(db);
    expect(saved).toMatchObject({
      generation: 2,
      values: [{ position: 3, highWater: 3 }, "second"],
    });
    await applyPage(db, changePage("second", "empty", [3, []]));
    expect(await checkpoint(db)).toEqual({
      generation: 3,
      values: [saved.values[0], "empty"],
    });
    await applyPage(db, changePage("empty", "later", [4, [4]]));
    expect(await checkpoint(db)).toMatchObject({
      generation: 4,
      values: [{ position: 4, highWater: 4 }, "later"],
    });
  } finally {
    db.close();
  }
});

it("resumes an older checkpoint without a stored snapshot boundary", async () => {
  const db = await openReplica("legacy changes");
  try {
    await applyPage(db, changePage(null, "start", [2, [1]]));
    const { generation, values } = await checkpoint(db);
    const {
      bytes: image,
      revision,
      position,
    } = values[0] as { bytes: Uint8Array; revision: bigint; position: number };
    await commitRows(db, confirmedScope(binding), {
      expected: generation,
      rows: [["state", { bytes: image, revision, position }]],
    });
    await applyPage(db, changePage("start", "finish", [2, [2]]));
    expect(await checkpoint(db)).toMatchObject({
      generation: 3,
      values: [{ position: 2, highWater: 2 }, "finish"],
    });
  } finally {
    db.close();
  }
});

const bodyText = "Clay kiln\n雪 😀 e\u0301";
if (!changes || !("Changes" in changes)) throw new Error("Missing V2 fixture");
const [record] = changes.Changes.changes;
if (record?.effect?.command !== "Add") throw new Error("Missing fixture Add");
const item = record.effect.item;
const put = {
  position: 1,
  action: "put",
  kind: "items",
  generation: 1,
  id: item,
  body: { id: item, text: bodyText, title: null, url: null },
};
const add = { position: 2, action: "typed", record };
const resourceFrame = (start: number, cursor: string, events: unknown[]) =>
  bytes(
    JSON.stringify({
      version: 2,
      destination: binding.remote,
      epoch: binding.epoch,
      stream: "first-stream",
      start,
      high_water: 2,
      cursor,
      events,
    }),
  );
const initial = {
  binding,
  expectedGeneration: 0,
  expectedCursor: null,
  frame: resourceFrame(0, "pending", [put]),
};
const complete = {
  binding,
  expectedGeneration: 1,
  expectedCursor: "pending",
  frame: resourceFrame(1, "ready", [add]),
};
const pending = {
  generation: 1,
  cursor: "pending",
  position: 1,
  typedPosition: 0,
  highWater: 2,
  items: [],
  text: undefined,
};

it("keeps V2 bodies pending across reopen and preserves the V1 checkpoint", async () => {
  const name = "split V2";
  let db = await openReplica(name);
  try {
    await applyPage(db, changePage(null, "v1", [1, [1]]));
    const v1 = await checkpoint(db);
    expect(await readResources(db, binding)).toMatchObject({
      cursor: null,
      generation: 0,
      items: [],
    });
    const copy = structuredClone(initial);
    const writing = applyResourcePage(db, copy);
    copy.frame.fill(0);
    copy.binding.device = "changed";
    expect(await writing).toMatchObject({ revision: 1 });
    db.close();
    db = await openReplica(name);
    expect(await readResources(db, binding, item)).toEqual(pending);
    const interrupted = {
      transaction: (names: string | string[], mode?: IDBTransactionMode) => {
        const tx = db.transaction(names, mode);
        if (mode === "readwrite")
          queueMicrotask(() => {
            tx.abort();
          });
        return tx;
      },
    } as IDBDatabase;
    await expect(applyResourcePage(interrupted, complete)).rejects.toThrow(
      "aborted",
    );
    db.close();
    db = await openReplica(name);
    expect(await readResources(db, binding, item)).toEqual(pending);
    await applyResourcePage(db, complete);
    db.close();
    db = await openReplica(name);
    expect(
      await readResources(db, { ...binding, last_sequence: 8 }, item),
    ).toEqual({
      generation: 2,
      cursor: "ready",
      position: 2,
      typedPosition: 1,
      highWater: 2,
      items: [item],
      text: bodyText,
    });
    expect((await readResources(db, binding)).text).toBeUndefined();
    expect(await checkpoint(db)).toEqual(v1);
  } finally {
    db.close();
  }
});

it("rejects stale V2 pages and isolates all components of a replica", async () => {
  const db = await openReplica("V2 identity");
  try {
    const attempts = await Promise.allSettled([
      applyResourcePage(db, initial),
      applyResourcePage(db, initial),
    ]);
    expect(
      attempts.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    for (const request of [
      { ...complete, expectedCursor: "stale" },
      { ...complete, expectedGeneration: 0 },
      { ...complete, frame: resourceFrame(1, "invalid", []) },
    ])
      await expect(applyResourcePage(db, request)).rejects.toBeDefined();
    const other = "550e8400-e29b-41d4-a716-446655440001";
    for (const foreign of [
      { ...binding, device: "device:" + other },
      { ...binding, local: "library:" + other },
      { ...binding, epoch: "incarnation:" + other },
      { ...binding, incarnation: "incarnation:" + other },
      ...(["server", "library", "account"] as const).map((key) => ({
        ...binding,
        remote: { ...binding.remote, [key]: key + ":" + other },
      })),
    ]) {
      expect((await readResources(db, foreign, item)).generation).toBe(0);
      await expect(
        applyResourcePage(db, { ...complete, binding: foreign }),
      ).rejects.toBeDefined();
    }
    expect(await readResources(db, binding, item)).toEqual(pending);
  } finally {
    db.close();
  }
});
