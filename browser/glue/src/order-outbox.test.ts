import { expect, it, vi } from "vitest";
import { first, second, another, bytes, inbox } from "./archive-group-fixture";
import { binding, change, publish } from "./resource-page-fixture";
import {
  db,
  guard,
  reopen,
  row,
  receipt,
  outbox,
  snapshot,
  queueFolder,
  stage as tag,
  read as readTag,
} from "./tag-outbox-fixture";
import { readPendingFolder } from "./folder-outbox";
import {
  readPendingArchive,
  stageArchive,
  PendingLibraryEdit,
  confirmArchive,
} from "./archive-outbox";
import {
  stageOrder,
  readPendingOrder,
  orderChoice,
  type OrderOutcome,
  type OrderAction,
} from "./order-outbox";
import {
  expected,
  items,
  third,
  read,
  stage,
  confirm,
  reply,
} from "./order-outbox-fixture";
import * as storage from "./storage";
it("pins the displayed and proposed order through restart, later downloads and exact retries", async () => {
  const before = await snapshot();
  expect(await read()).toBeUndefined();
  const proposed = [...items],
    original = [...expected];
  const staging = stage({ items: proposed, expected: original });
  proposed.reverse();
  original.reverse();
  const pending = await staging;
  expect(pending).toMatchObject({ items, expected, sequence: 1 });
  expect(await snapshot()).toEqual(before);
  const saved = structuredClone(pending);
  pending.bytes.fill(0);
  await reopen();
  await publish(db, "ordered", [
    await change(5, { command: "Reorder", items }, 8),
  ]);
  expect((await snapshot()).organization?.order).toEqual(items);
  expect(await read()).toEqual(saved);
  const retry = { items, retryOperation: saved.operation };
  expect(orderChoice(items, retry.retryOperation)).toEqual(items);
  expect(await stage(retry)).toEqual(saved);
  const body = reply(saved);
  const confirming = confirm(saved, body);
  body.fill(0);
  const result: OrderOutcome = await confirming;
  expect(result).toBe("Accepted");
  expect(await read()).toBeUndefined();
  expect(await row(receipt(saved.operation))).toBeDefined();
  expect(await row(outbox(saved.operation))).toBeUndefined();
});

const archive = () =>
  stageArchive(db, binding, { item: first, target: "Archived", guard });
const group = () =>
  stageArchive(db, binding, {
    items: [first, second],
    displayed: [inbox(first), inbox(second)],
    target: "Archived",
    guard,
  });
const folder = () => readPendingFolder(db, binding, guard);

it.each([
  ["folder", queueFolder],
  ["single", archive],
  ["group", group],
  ["tag", tag],
] as const)("waits behind an earlier %s edit", async (_, reserve) => {
  await reserve();
  await expect(stage()).rejects.toBeInstanceOf(PendingLibraryEdit);
  expect(await read()).toBeUndefined();
});

it("holds a later folder and blocks all other reservations until confirmed", async () => {
  const saved = await stage();
  const folderOp = await queueFolder();
  expect(await folder()).toBeUndefined();
  expect(await readTag()).toBeUndefined();
  expect(await readPendingArchive(db, binding, guard)).toBeUndefined();
  for (const reserve of [archive, group, tag, stage])
    await expect(reserve()).rejects.toBeInstanceOf(PendingLibraryEdit);
  await expect(
    confirmArchive(db, binding, {
      operation: saved.operation,
      replyBytes: reply(saved),
      guard,
    }),
  ).rejects.toThrow();
  expect(await read()).toEqual(saved);
  await confirm(saved, reply(saved, "NoOp"));
  expect(await folder()).toMatchObject({ operation: folderOp, sequence: 2 });
});

it("rejects altered retries, fresh stale displays and missing hidden articles without writes", async () => {
  for (const choice of [
    { items: expected, expected },
    { items, expected: [second, first, third] },
    { items: [second, first], expected: [first, second] },
    { items: [first, second, "item:" + crypto.randomUUID()], expected },
  ])
    await expect(stage(choice)).rejects.toBeDefined();
  const saved = await stage();
  const retryOperation = saved.operation;
  for (const retry of [
    { items, retryOperation: "operation:" + another },
    { items: expected, retryOperation },
    { items, retryOperation, expected: [third, second, first] },
  ])
    await expect(stage(retry)).rejects.toThrow();
  expect(await stage({ items, expected, retryOperation })).toEqual(saved);
  await publish(db, "tag-created", [
    await change(5, { command: "CreateTag", tag: "tag:" + another }, 8),
  ]);
  await publish(db, "tag-added", [
    await change(
      6,
      {
        command: "AddTag",
        item: first,
        tag: "tag:" + another,
        membership: "membership:" + another,
      },
      9,
    ),
  ]);
  expect(await stage({ items, retryOperation })).toEqual(saved);
});

it("validates both input orders and the retry operation before opening the store", async () => {
  const reads = vi.spyOn(storage, "readCheckpoint");
  const large = Array.from(
    { length: 4096 },
    () => "item:" + crypto.randomUUID(),
  );
  expect(orderChoice(large)).toEqual(large);
  for (const invalid of [
    null,
    {},
    [],
    [first],
    [first, first],
    [first, first.toUpperCase()],
    Array<string>(3),
    [first, "x".repeat(10000)],
    Array<string>(4097),
    Array<string>(256).fill("雪".repeat(64)),
    Array<string>(4096).fill("x".repeat(64)),
    Object.assign([...items], { label: "unexpected" }),
  ]) {
    for (const action of [
      { items: invalid, expected },
      { items, expected: invalid },
    ])
      await expect(
        stage(action as unknown as OrderAction),
      ).rejects.toBeDefined();
  }
  for (const retry of [first, "x".repeat(65), null])
    await expect(
      stage({ items, retryOperation: retry } as OrderAction),
    ).rejects.toBeDefined();
  expect(reads).not.toHaveBeenCalled();
  const oversized = large.slice(0, 257);
  await expect(stage({ items: oversized, expected })).rejects.toThrow();
  await expect(stage({ items, expected: oversized })).rejects.toThrow();
});

it.each([
  [{ PermanentRejection: "Deleted" }, "RejectedDeleted"],
  [{ PermanentRejection: "InvalidState" }, "RejectedInvalidState"],
] as const)(
  "releases only a verified terminal rejection %o",
  async (result, outcome) => {
    const saved = await stage();
    for (const invalid of [
      new Uint8Array(4097),
      bytes({}),
      reply({ ...saved, operation: "operation:" + another }),
      reply(saved, { PermanentRejection: "ChangedPayload" }),
    ])
      await expect(confirm(saved, invalid)).rejects.toBeDefined();
    expect(await read()).toEqual(saved);
    expect(await confirm(saved, reply(saved, result))).toBe(outcome);
    const next = await stage();
    expect(next.sequence).toBe(2);
    expect(await row(receipt(saved.operation))).toBeDefined();
  },
);

it("checks the selected device, retirement and late resource changes before committing", async () => {
  const changing = structuredClone(binding);
  const reading = readPendingOrder(db, changing, guard);
  changing.device = "device:" + another;
  await expect(reading).rejects.toThrow();
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (store, where, action) => {
      await publish(db, "reordered", [
        await change(5, { command: "Reorder", items }, 8),
      ]);
      return commit(store, where, action);
    },
  );
  await expect(stage()).rejects.toThrow("generation changed");
  expect(await row("state")).toBeUndefined();
  await expect(stage()).rejects.toBeDefined();
  let live = true;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    (store, where, action) => {
      live = false;
      return commit(store, where, action);
    },
  );
  await expect(
    stageOrder(db, binding, {
      items: expected,
      expected: items,
      guard: () => {
        if (!live) throw Error("retired");
      },
    }),
  ).rejects.toThrow("retired");
  expect(await read()).toBeUndefined();
});
