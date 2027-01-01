import { it, vi, expect } from "vitest";
import { SourceDigest } from "../../../target/browser-store/openpaper_browser";
import {
  db,
  scope,
  guard,
  create,
  marker,
  stage,
  read,
  confirm,
  reply,
  row,
  outbox,
  receipt,
  queueFolder,
  capture,
  add,
} from "./tag-outbox-fixture";
import { binding, change, publish } from "./resource-page-fixture";
import {
  another,
  first as item,
  folder as target,
} from "./archive-group-fixture";
import {
  confirmArchive,
  PendingLibraryEdit,
  stageArchive,
} from "./archive-outbox";
import { readPendingFolder } from "./folder-outbox";
import { confirmTag, readPendingTag, stageTag } from "./tag-outbox";
import * as storage from "./storage";

const foreign = { ...binding, device: "device:" + another };
const operationPrefix = "operation:";
const archiveKey = "pending-archive";
const library = () =>
  storage.readCheckpoint(db, scope, ["binding", "state", marker, archiveKey]);
const write = async (rows: [string, unknown][], remove: string[] = []) =>
  storage.commitRows(db, scope, {
    expected: (await library()).generation,
    rows,
    remove,
  });
const folder = () => readPendingFolder(db, binding, guard);

it("refuses damaged or ambiguous markers even when the request and receipt are intact", async () => {
  const pending = await stage();
  const { operation, sequence, command } = pending;
  const header = { command, operation, sequence };
  for (const invalid of [
    null,
    {},
    { ...header, sequence: 1.5 },
    { ...header, sequence: 2 },
    { ...header, operation: operationPrefix + another },
    { ...header, command: { ...create, tag: "tag:" + another } },
    { ...header, target: "Root" },
    { ...header, command: { ...create, label: "extra" } },
  ]) {
    await write([[marker, invalid]]);
    await expect(read()).rejects.toBeDefined();
    await expect(confirm(pending)).rejects.toBeDefined();
    await expect(folder()).rejects.toBeDefined();
    expect(await row(outbox(operation))).toBeDefined();
  }
  await write([
    [marker, header],
    [archiveKey, {}],
  ]);
  await expect(read()).rejects.toBeDefined();
  await write([], [archiveKey, marker]);
  await expect(read()).rejects.toBeDefined();
  await expect(folder()).rejects.toBeDefined();
  await expect(stage()).rejects.toBeInstanceOf(PendingLibraryEdit);
});

it("pins the destination and exact POST independently of the stored digest", async () => {
  const pending = await stage();
  const key = outbox(pending.operation);
  const saved = (await row(key)) as {
    bytes: Uint8Array;
    hash: string;
    destination: typeof binding.remote;
  };
  const bytes = new Uint8Array([...pending.bytes, 32]);
  const digest = new SourceDigest();
  digest.update(bytes);
  for (const broken of [
    { ...saved, bytes, hash: digest.finish() },
    { ...saved, hash: "changed" },
    { ...saved, bytes: new Uint8Array(1048577) },
    {
      ...saved,
      destination: { ...binding.remote, account: "account:" + another },
    },
  ]) {
    await write([[key, broken]]);
    await expect(read()).rejects.toBeDefined();
    await expect(confirm(pending)).rejects.toBeDefined();
  }
  await write([], [key]);
  await expect(read()).rejects.toBeDefined();
  await expect(stage()).rejects.toBeInstanceOf(PendingLibraryEdit);
  await expect(
    stageArchive(db, binding, { item, target: "Inbox", guard }),
  ).rejects.toBeInstanceOf(PendingLibraryEdit);
});

it("rejects torn, oversized and cross-bound checkpoints before freeing any sequence", async () => {
  const pending = await stage();
  const saved = receipt(pending.operation);
  const image = (await row(saved)) as { revision: bigint; bytes: Uint8Array };
  const state = (await row("state")) as typeof image;
  const wrapped = 1n + (1n << 64n);
  for (const [key, value] of [
    [saved, { ...image, revision: wrapped }],
    [saved, { ...image, bytes: image.bytes.slice(68) }],
    [saved, { ...image, bytes: new Uint8Array(3145729) }],
    ["state", { ...state, revision: wrapped }],
    ["state", { ...state, bytes: new Uint8Array(1) }],
    ["binding", JSON.stringify({ ...binding, last_sequence: 2 })],
    ["binding", JSON.stringify({ ...foreign, last_sequence: 1 })],
  ] as const) {
    const original = await row(key);
    await write([[key, value]]);
    await expect(read()).rejects.toBeDefined();
    await expect(confirm(pending)).rejects.toBeDefined();
    await write([[key, original]]);
  }
  await write([], [saved]);
  await expect(confirm(pending)).rejects.toBeDefined();
  expect(await row(marker)).toBeDefined();
});

it("never skips an unassociated outbox entry or a gap behind a tag", async () => {
  const pending = await stage();
  const missing = await queueFolder();
  const last = await queueFolder();
  expect(await read()).toEqual(pending);
  const orphan = outbox(operationPrefix + another);
  await write([[orphan, await row(outbox(last))]]);
  await expect(read()).rejects.toBeDefined();
  await write([], [orphan, outbox(missing)]);
  const gap = "sequence gap";
  await expect(read()).rejects.toThrow(gap);
  await expect(confirm(pending)).rejects.toThrow(gap);
  await expect(folder()).rejects.toThrow(gap);
});

it("protects an earlier receipt against a UUID collision and allocates a single concurrent edit", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const key = receipt(operationPrefix + id);
  await write([[key, true]]);
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(id);
  await expect(stage()).rejects.toBeInstanceOf(PendingLibraryEdit);
  expect(await row(key)).toBe(true);
  const attempts = await Promise.allSettled([stage(), stage()]);
  expect(
    attempts.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect((await read())?.sequence).toBe(1);
});

it("pins the selected device and distinguishes a tag reply from an archive reply", async () => {
  const pending = await stage();
  await expect(readPendingTag(db, foreign, guard)).rejects.toThrow(
    "selection changed",
  );
  const changing = structuredClone(binding);
  const reading = readPendingTag(db, changing, guard);
  changing.device = foreign.device;
  await expect(reading).rejects.toThrow("selection changed");
  const replyBytes = reply(pending);
  const action = { operation: pending.operation, guard, replyBytes };
  await expect(confirmArchive(db, binding, action)).rejects.toThrow();
  await expect(confirmTag(db, foreign, action)).rejects.toThrow();
  expect(await read()).toEqual(pending);
});

it("aborts if the article moves between the witness and the reservation", async () => {
  await capture();
  const before = await library();
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (store, where, action) => {
      await publish(db, "moved", [
        await change(3, { command: "CreateFolder", folder: target }),
        await change(4, { command: "Move", items: [item], folder: target }),
      ]);
      return commit(store, where, action);
    },
  );
  await expect(stage(add)).rejects.toThrow("generation changed");
  await expect(stage(add)).rejects.toThrow("Article selection changed");
  expect(await library()).toEqual(before);
  expect(await read()).toBeUndefined();
});

it("rolls back every staged row when the last put fails", async () => {
  const before = await library();
  const commit = storage.commitRows;
  const attempt = vi.spyOn(storage, "commitRows");
  attempt.mockImplementationOnce((store, where, action) =>
    commit(store, where, {
      ...action,
      rows: [...action.rows, ["uncloneable", guard]],
    }),
  );
  await expect(stage()).rejects.toBeDefined();
  const { operation } = attempt.mock.calls[0]?.[2].rows.find(
    ([key]) => key === marker,
  )?.[1] as { operation: string };
  expect(await row(receipt(operation))).toBeUndefined();
  expect(await row(outbox(operation))).toBeUndefined();
  expect(await library()).toEqual(before);
  expect(await read()).toBeUndefined();
});

it("rechecks view liveness inside both write transactions", async () => {
  const commit = storage.commitRows;
  let active = true;
  const live = () => {
    if (!active) throw Error("retired");
  };
  const retire = () =>
    vi
      .spyOn(storage, "commitRows")
      .mockImplementationOnce((store, where, change) => {
        active = false;
        return commit(store, where, change);
      });
  retire();
  await expect(
    stageTag(db, binding, { command: create, guard: live }),
  ).rejects.toThrow("retired");
  expect(await read()).toBeUndefined();
  active = true;
  const pending = await stage();
  retire();
  await expect(
    confirmTag(db, binding, {
      operation: pending.operation,
      replyBytes: reply(pending),
      guard: live,
    }),
  ).rejects.toThrow("retired");
  expect(await read()).toEqual(pending);
});

it("rejects a later folder racing confirmation and keeps both requests", async () => {
  const pending = await stage();
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (store, where, action) => {
      await queueFolder();
      return commit(store, where, action);
    },
  );
  await expect(confirm(pending)).rejects.toThrow("generation changed");
  expect(await read()).toEqual(pending);
  await confirm(pending);
  expect((await folder())?.sequence).toBe(2);
});

it("blocks both readers when two valid later folders claim the same sequence", async () => {
  const pending = await stage();
  const {
    values: [initialBinding, initialState],
  } = await library();
  const first = await queueFolder();
  const saved = await row(outbox(first));
  const proof = await row(receipt(first));
  await write(
    [
      ["binding", initialBinding],
      ["state", initialState],
    ],
    [outbox(first), receipt(first)],
  );
  await queueFolder();
  await write([
    [outbox(first), saved],
    [receipt(first), proof],
  ]);
  const duplicate = "Duplicate pending device sequence";
  await expect(read()).rejects.toThrow(duplicate);
  await expect(folder()).rejects.toThrow(duplicate);
  await expect(confirm(pending)).rejects.toThrow(duplicate);
});

it("rejects oversized archive markers before serializing them during tag recovery", async () => {
  const long = "x".repeat(20000);
  const operation = operationPrefix + another;
  const base = { operation, sequence: 1, target: "Inbox" };
  for (const fields of [
    { item: long },
    { items: [item, long] },
    { item, target: "folder:" + long },
    { item, operation: operationPrefix + long },
  ]) {
    await write([[archiveKey, { ...base, ...fields }]]);
    const encode = vi.spyOn(JSON, "stringify");
    await expect(read()).rejects.toBeDefined();
    const copied = encode.mock.results.some(
      ({ value }) => typeof value === "string" && value.includes(long),
    );
    encode.mockRestore();
    expect(copied).toBe(false);
  }
});
