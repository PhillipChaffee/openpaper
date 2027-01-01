import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import {
  applyPage,
  applyResourcePage,
  initializeStore,
  listResourceSummaries,
  prepareResourcePoll,
  readResources,
} from "./web";
import { confirmedScope } from "./confirmed";
import { commitRows, openStore, readCheckpoint } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const bytes = (text: string) => new TextEncoder().encode(text);
const v1 = new TextDecoder()
  .decode(readFixture("../fixtures/wire/valid.ndjson"))
  .split("\n")
  .find((line) => line.includes('"Changes"'));
if (!v1) throw new Error("Missing change fixture");
const { payload } = JSON.parse(v1) as {
  payload: { Changes: { changes: [{ effect: { item: string } }] } };
};
const [record] = payload.Changes.changes;
const incarnationPrefix = "incarnation:";
const id = "550e8400-e29b-41d4-a716-446655440000";
const binding = {
  local: "library:" + id,
  remote: {
    server: "server:" + id,
    account: "account:" + id,
    library: "library:" + id,
  },
  device: "device:" + id,
  epoch: incarnationPrefix + id,
  incarnation: incarnationPrefix + id,
  last_sequence: 0,
};
const checkpoint = (db: IDBDatabase) =>
  readCheckpoint(db, confirmedScope(binding), ["state", "cursor"]);
const openReplica = (name: string) => openStore(name, () => {});

const bodyText = "Clay kiln\n雪 😀 e\u0301";
const excerpt = "Clay kiln 雪 😀 e\u0301";
const item = record.effect.item;
const placement = { lifecycle: "Inbox", generation: 1, folder: null };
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
  portable: undefined,
};
const confirmed = {
  generation: 2,
  cursor: "ready",
  position: 2,
  typedPosition: 1,
  highWater: 2,
  items: [item],
  text: bodyText,
  articleGeneration: 1,
  wordEnds: Uint32Array.of(4, 9, 11, 16),
  portable: `{"id":"${item}","text":${JSON.stringify(bodyText)},"title":null,"url":null,"version":1}`,
};
it("keeps V2 bodies pending across reopen and preserves the V1 checkpoint", async () => {
  const name = "split V2";
  let db = await openReplica(name);
  try {
    await applyPage(db, { binding, expectedCursor: null, frame: bytes(v1) });
    const old = await checkpoint(db);
    expect(await listResourceSummaries(db, binding)).toEqual([]);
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
    expect(await listResourceSummaries(db, binding)).toEqual([]);
    const bad = {
      transaction: (names: string | string[], mode?: IDBTransactionMode) => {
        const tx = db.transaction(names, mode);
        if (mode === "readwrite")
          queueMicrotask(() => {
            tx.abort();
          });
        return tx;
      },
    } as IDBDatabase;
    await expect(applyResourcePage(bad, complete)).rejects.toThrow("aborted");
    db.close();
    db = await openReplica(name);
    expect(await readResources(db, binding, item)).toEqual(pending);
    await applyResourcePage(db, complete);
    db.close();
    db = await openReplica(name);
    expect(
      await readResources(db, { ...binding, last_sequence: 8 }, item),
    ).toEqual(confirmed);
    expect((await readResources(db, binding)).text).toBeUndefined();
    expect(await listResourceSummaries(db, binding)).toEqual([
      { id: item, title: null, url: null, ...placement, wordCount: 4, excerpt },
    ]);
    expect(await checkpoint(db)).toEqual(old);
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
      { ...binding, epoch: incarnationPrefix + other },
      { ...binding, incarnation: incarnationPrefix + other },
      ...(["server", "library", "account"] as const).map((key) => ({
        ...binding,
        remote: { ...binding.remote, [key]: key + ":" + other },
      })),
    ]) {
      expect((await readResources(db, foreign, item)).generation).toBe(0);
      const request = { ...complete, binding: foreign };
      await expect(applyResourcePage(db, request)).rejects.toBeDefined();
    }
    expect(await readResources(db, binding, item)).toEqual(pending);
  } finally {
    db.close();
  }
});

it("rejects incomplete or foreign V2 rows without replacing them", async () => {
  const db = await openReplica("damaged resources");
  const scope = ["resources-v2", ...confirmedScope(binding)];
  const raw = () => readCheckpoint(db, scope, ["state", "cursor"]);
  try {
    await expect(
      readResources(db, { ...binding, device: "invalid" }),
    ).rejects.toThrow("Invalid V2 binding");
    await applyResourcePage(db, initial);
    const {
      values: [state, cursor],
    } = await raw();
    const foreign = {
      ...binding,
      device: "device:550e8400-e29b-41d4-a716-446655440001",
    };
    await commitRows(db, ["resources-v2", ...confirmedScope(foreign)], {
      expected: 0,
      rows: [
        ["state", state],
        ["cursor", cursor],
      ],
    });
    await expect(readResources(db, foreign, item)).rejects.toBeDefined();
    await expect(prepareResourcePoll(db, foreign)).rejects.toBeDefined();
    await expect(listResourceSummaries(db, foreign)).rejects.toBeDefined();
    await expect(
      applyResourcePage(db, { ...complete, binding: foreign }),
    ).rejects.toBeDefined();
    for (const [image, token] of [
      [null, cursor],
      [new Uint8Array(), cursor],
      [state, null],
      [state, ""],
      [state, "other"],
    ]) {
      const tx = db.transaction("rows", "readwrite");
      const rows = tx.objectStore("rows");
      rows.put(image, [...scope, "state"]);
      rows.put(token, [...scope, "cursor"]);
      const before = await raw();
      await expect(readResources(db, binding, item)).rejects.toBeDefined();
      await expect(prepareResourcePoll(db, binding)).rejects.toBeDefined();
      await expect(applyResourcePage(db, complete)).rejects.toBeDefined();
      expect(await raw()).toEqual(before);
    }
  } finally {
    db.close();
  }
});

it("builds bounded polls from one checkpoint and rejects a delayed response", async () => {
  const name = "V2 poll";
  let db = await openReplica(name);
  const decode = (body: Uint8Array) =>
    JSON.parse(new TextDecoder().decode(body)) as unknown;
  try {
    const selected = structuredClone(binding);
    const start = prepareResourcePoll(db, selected);
    selected.device = "different";
    const first = await start;
    const title = "組版 e\u0301 🌱";
    const url = "https://example.invalid/本?ref=🌱";
    const putWithTitle = { ...put, body: { ...put.body, title, url } };
    expect(decode(first.body)).toEqual({
      epoch: binding.epoch,
      cursor: null,
      limit: 2,
      bounded_limit: 64,
    });
    expect(first).toMatchObject({
      binding,
      expectedCursor: null,
      expectedGeneration: 0,
    });
    await applyResourcePage(db, {
      ...first,
      frame: resourceFrame(0, "pending", [putWithTitle]),
    });
    db.close();
    db = await openReplica(name);
    const resumed = await prepareResourcePoll(db, binding);
    expect(decode(resumed.body)).toEqual({
      epoch: binding.epoch,
      cursor: pending.cursor,
      limit: 2,
      bounded_limit: 64,
    });
    expect(resumed).toMatchObject({
      expectedCursor: pending.cursor,
      expectedGeneration: 1,
    });
    await applyResourcePage(db, { ...resumed, frame: complete.frame });
    db.close();
    db = await openReplica(name);
    expect(await listResourceSummaries(db, binding)).toEqual([
      { id: item, title, url, ...placement, wordCount: 4, excerpt },
    ]);
    const stale = await prepareResourcePoll(db, binding);
    expect(decode(stale.body)).toEqual({
      epoch: binding.epoch,
      cursor: confirmed.cursor,
      limit: 2,
      bounded_limit: 64,
    });
    const frame = resourceFrame(2, "ready", []);
    await applyResourcePage(db, { ...stale, frame });
    await expect(applyResourcePage(db, { ...stale, frame })).rejects.toThrow(
      "checkpoint changed",
    );
    expect(await prepareResourcePoll(db, binding)).toMatchObject({
      expectedGeneration: 3,
      expectedCursor: "ready",
    });
    expect((await readResources(db, binding, item)).text).toEqual(bodyText);
  } finally {
    db.close();
  }
});
