import { it, expect, vi } from "vitest";
import { binding, change, publish } from "./resource-page-fixture";
import {
  bytes,
  first as item,
  items,
  inbox,
  another,
  folder,
} from "./archive-group-fixture";
import {
  db,
  tag,
  create,
  add,
  remove,
  displayed,
  guard,
  marker,
  stage,
  confirm,
  reply,
  read,
  row,
  snapshot,
  outbox,
  receipt,
  capture,
  envelope,
  membership,
  later,
  queueFolder,
  reopen,
} from "./tag-outbox-fixture";
import { archiveChoice } from "./archive-outbox-store";
import { readPendingFolder } from "./folder-outbox";
import {
  readPendingArchive,
  stageArchive,
  PendingLibraryEdit,
} from "./archive-outbox";
import {
  confirmTag,
  stageTag,
  tagChoice,
  type TagSelection,
  type TagCommand,
  type TagAction,
  type TagOutcome,
} from "./tag-outbox";
import type { ArticleOrganization } from "./resources";
import * as storage from "./storage";

const otherOperation = "operation:" + another;
const stale = "selection changed";

it("reserves, reopens and settles a tag without predicting a downloaded change", async () => {
  const before = await snapshot();
  expect(await read()).toBeUndefined();
  const pending = await stage();
  expect(envelope(pending)).toMatchObject({ command: create, generations: {} });
  const original = structuredClone(pending);
  pending.bytes.fill(0);
  await reopen();
  expect(await read()).toEqual(original);
  const body = reply(original);
  const confirming = confirm(original, body);
  body.fill(0);
  const outcome: TagOutcome = await confirming;
  expect(outcome).toBe("Accepted");
  expect(await read()).toBeUndefined();
  expect(await row(receipt(original.operation))).toBeDefined();
  expect(await row(outbox(original.operation))).toBeUndefined();
  expect(await snapshot()).toEqual(before);
  await expect(stage(add)).rejects.toBeDefined();
  await capture();
  const added = await stage(add);
  expect(added.sequence).toBe(2);
  expect(envelope(added)).toMatchObject({
    command: add,
    generations: { [item]: 1 },
  });
  await expect(confirm(added, reply(added, "NoOp"))).resolves.toBe("NoOp");
});

it("pins the removal observations across a later download and caller mutation", async () => {
  await capture();
  await publish(db, "added", [await change(3, add)]);
  const organization: ArticleOrganization | undefined = (await snapshot())
    .organization;
  const pair = organization?.memberships.find(
    (entry) => entry.item === item && entry.tag === tag,
  );
  if (!pair) throw Error("Expected a confirmed membership");
  const command = { command: "RemoveTag" as const, ...pair };
  const shown = { ...displayed };
  const selection: TagSelection = { command, displayed: shown };
  const staging = stageTag(db, binding, { ...selection, guard });
  command.observed.push(later);
  shown.id = "changed";
  const pending = await staging;
  expect(envelope(pending).command).toEqual(remove);
  await publish(db, "more", [await change(4, { ...add, membership: later })]);
  expect((await snapshot()).organization?.memberships[0]?.observed).toEqual([
    membership,
    later,
  ]);
  expect(await read()).toEqual(pending);
  const retry: TagAction = {
    command: pending.command,
    retry: pending.operation,
  };
  expect(tagChoice(retry.command, retry.retry)).toEqual(remove);
  await expect(
    confirm(pending, reply(pending, { PermanentRejection: "Deleted" })),
  ).resolves.toBe("RejectedDeleted");
  await expect(stage(remove)).rejects.toBeDefined();
});

const readFolder = () => readPendingFolder(db, binding, guard);
const archive = () =>
  stageArchive(db, binding, { item, target: "Archived", guard });
const group = () =>
  stageArchive(db, binding, {
    items,
    displayed: items.map(inbox),
    target: "Root",
    guard,
  });
const readArchive = () => readPendingArchive(db, binding, guard);

it("holds a later V1 folder behind the tag and prevents archive, group or tag overtaking", async () => {
  const pending = await stage();
  const op = await queueFolder();
  const saved = await row(outbox(op));
  expect(saved).toBeDefined();
  expect(await readArchive()).toBeUndefined();
  expect(await readFolder()).toBeUndefined();
  for (const action of [archive, group, stage])
    await expect(action()).rejects.toBeInstanceOf(PendingLibraryEdit);
  expect(await read()).toEqual(pending);
  await confirm(pending);
  expect(await row(outbox(op))).toEqual(saved);
  expect(await readFolder()).toMatchObject({ operation: op, sequence: 2 });
  await expect(stage()).rejects.toBeInstanceOf(PendingLibraryEdit);
  expect(await read()).toBeUndefined();
});

it("preserves earlier group work and refuses an unrelated confirmation", async () => {
  const second = items[0];
  await publish(db, "second", [
    {
      position: 3,
      action: "put",
      kind: "items",
      generation: 1,
      id: second,
      body: { id: second, text: "other" },
    },
    await change(2, { command: "Add", item: second }, 4),
  ]);
  const pending = await group();
  await expect(stage()).rejects.toBeInstanceOf(PendingLibraryEdit);
  expect(await read()).toBeUndefined();
  await expect(
    confirmTag(db, binding, {
      operation: pending.operation,
      replyBytes: bytes({}),
      guard,
    }),
  ).rejects.toThrow();
  expect(await readArchive()).toEqual(pending);
});

it("validates the complete selection before storage and refuses hidden metadata", async () => {
  const reads = vi.spyOn(storage, "readCheckpoint");
  for (const command of [
    null,
    {},
    { command: "Add", item },
    { command: "AddTag", tag },
    { command: "Unknown", item, tag },
    { ...add, tag: "x".repeat(100) },
    { ...create, tag: item },
    { ...create, name: undefined },
    { ...add, displayed },
    { ...add, membership: tag },
    { ...add, item: null },
    { ...remove, observed: [later, membership] },
    { ...remove, observed: [membership, membership] },
    { ...remove, observed: Array<string>(3) },
    {
      ...remove,
      observed: Object.assign(Array<string>(1), { extra: membership }),
    },
    { ...remove, observed: Array<string>(4097) },
    { ...remove, observed: "bad" },
    { ...remove, observed: [] },
    { ...remove, observed: [membership], toJSON: () => remove },
  ])
    await expect(
      stageTag(db, binding, {
        command: command as TagCommand,
        guard,
        displayed,
      }),
    ).rejects.toBeDefined();
  expect(() => tagChoice(create, "bad")).toThrow();
  await expect(stageTag(db, binding, { command: add, guard })).rejects.toThrow(
    stale,
  );
  for (const invalid of [
    { ...displayed, generation: NaN },
    { ...displayed, generation: 0 },
    { ...displayed, lifecycle: undefined },
    { ...displayed, folder: undefined },
  ])
    await expect(
      stageTag(db, binding, {
        command: add,
        guard,
        displayed: invalid as typeof displayed,
      }),
    ).rejects.toThrow(stale);
  expect(reads).not.toHaveBeenCalled();
});

it("requires the displayed article at reservation even when the pair is still absent", async () => {
  await capture();
  for (const wrong of [
    { ...displayed, id: items[0] },
    { ...displayed, lifecycle: "Archived" as const },
    { ...displayed, lifecycle: "Trashed" as const },
    { ...displayed, generation: 2 },
    { ...displayed, folder },
  ]) {
    await expect(
      stageTag(db, binding, { command: add, displayed: wrong, guard }),
    ).rejects.toThrow(stale);
  }
  await publish(db, "moved", [
    await change(3, { command: "CreateFolder", folder }),
    await change(4, { command: "Move", items: [item], folder }),
  ]);
  await expect(stage(add)).rejects.toThrow(stale);
  const pending = await stageTag(db, binding, {
    command: add,
    displayed: { ...displayed, folder },
    guard,
  });
  const conflict = { PermanentRejection: "InvalidState" };
  await expect(confirm(pending, reply(pending, conflict))).resolves.toBe(
    "RejectedInvalidState",
  );
});

it("retains the original marker and receipt on malformed or unrelated replies", async () => {
  const pending = await stage();
  for (const body of [
    new Uint8Array(4097),
    bytes({}),
    reply(pending, { PermanentRejection: "Deleted" }),
    reply({ ...pending, operation: otherOperation }),
    bytes({
      operation: pending.operation,
      result: "Accepted",
      payload_hash: "a".repeat(64),
    }),
  ]) {
    await expect(confirm(pending, body)).rejects.toBeDefined();
  }
  await expect(
    confirm({ ...pending, operation: otherOperation }, reply(pending)),
  ).rejects.toThrow();
  expect(await read()).toEqual(pending);
  expect(await row(marker)).toEqual({
    command: create,
    operation: pending.operation,
    sequence: 1,
  });
});

it("keeps a full 256-item archive selection with a typed filing target and retry", () => {
  const ids = Array.from({ length: 256 }, () => "item:" + crypto.randomUUID());
  const choice = { items: ids, target: folder };
  expect(archiveChoice(choice, otherOperation)).toEqual(choice);
});
