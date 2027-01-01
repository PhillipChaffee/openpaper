import { afterEach, expect, it, vi } from "vitest";
import { deliverTag } from "./tag-delivery";
import { binding, change, publish } from "./resource-page-fixture";
import { another } from "./archive-group-fixture";
import { PendingLibraryEdit, stageArchive } from "./archive-outbox";
import { readPendingFolder } from "./folder-outbox";
import {
  add,
  capture,
  create,
  db,
  displayed,
  envelope,
  guard,
  later,
  membership,
  outbox,
  queueFolder,
  read,
  receipt,
  remove,
  reopen,
  reply,
  row,
  snapshot,
  stage,
  tagService,
} from "./tag-outbox-fixture";

afterEach(() => vi.unstubAllGlobals());

const otherOperation = "operation:" + another;
const changed = "changed";
const added = async () => publish(db, "added", [await change(3, add)]);

it.each([
  { command: create, result: "Accepted", outcome: "Accepted" },
  {
    command: add,
    result: { PermanentRejection: "InvalidState" },
    outcome: "RejectedInvalidState",
  },
  {
    command: remove,
    result: { PermanentRejection: "Deleted" },
    outcome: "RejectedDeleted",
  },
])(
  "delivers a fresh $command.command and verifies $outcome",
  async ({ command, result, outcome }) => {
    if (command.command !== "CreateTag") await capture();
    if (command.command === "RemoveTag") await added();
    const before = await snapshot();
    const service = tagService();
    service.post.mockImplementationOnce(async (_path, init) => {
      const pending = await read();
      if (!pending) throw Error("Missing reservation");
      expect(envelope(pending).command).toEqual(command);
      expect(init).toMatchObject({
        method: "POST",
        body: pending.bytes,
        credentials: "same-origin",
        redirect: "error",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": service.grant.csrf,
        },
      });
      return new Response(reply(pending, result));
    });
    await expect(
      deliverTag(db, service.selected, { command, displayed }),
    ).resolves.toBe(outcome);
    expect(service.post).toHaveBeenCalledOnce();
    expect(await read()).toBeUndefined();
    expect(await snapshot()).toEqual(before);
  },
);

it("pins the selection before yielding and replays only the exact lost POST", async () => {
  await capture();
  await added();
  const observed = [membership];
  const command = { ...remove, observed };
  const shown = {
    ...displayed,
    get excerpt(): string {
      throw Error("Unrelated article text was read");
    },
  };
  const service = tagService();
  service.post.mockRejectedValueOnce(Error("response lost"));
  const sending = deliverTag(db, service.selected, {
    command,
    displayed: shown,
  });
  observed.push(later);
  shown.generation++;
  await expect(sending).rejects.toThrow("response lost");
  await reopen();
  const original = await read();
  if (!original) throw Error("Missing reservation");
  expect(original.command).toEqual(remove);
  await publish(db, "replay-addition", [
    await change(4, { ...add, membership: later }),
  ]);
  expect(service.post.mock.calls[0]?.[1]?.body).toEqual(original.bytes);
  const retry = original.operation;
  await expect(
    deliverTag(db, service.selected, { command: original.command, displayed }),
  ).rejects.toBeInstanceOf(PendingLibraryEdit);
  await expect(
    deliverTag(db, service.selected, { command, retry }),
  ).rejects.toThrow(changed);
  expect(service.post).toHaveBeenCalledOnce();
  expect(await read()).toEqual(original);
  service.post.mockResolvedValueOnce(new Response(reply(original, "NoOp")));
  const action = { command: original.command, retry };
  const replay = deliverTag(db, service.selected, action);
  action.retry = otherOperation;
  await expect(replay).resolves.toBe("NoOp");
  expect(service.post.mock.calls[1]?.[1]?.body).toEqual(original.bytes);
  expect(await row(receipt(retry))).toBeDefined();
  action.retry = retry;
  const allocate = vi.spyOn(crypto, "randomUUID");
  await expect(deliverTag(db, service.selected, action)).rejects.toThrow(
    changed,
  );
  expect(allocate).not.toHaveBeenCalled();
  expect(service.post).toHaveBeenCalledTimes(2);
  expect(await read()).toBeUndefined();
});

it("compares every observed ID in order before sending a retry", async () => {
  await capture();
  await added();
  await publish(db, "retry-observations", [
    await change(4, { ...add, membership: later }),
  ]);
  const command = { ...remove, observed: [membership, later] };
  const pending = await stage(command);
  const retry = pending.operation;
  const service = tagService();
  const third = later.replace(/1$/u, "2");
  for (const action of [
    { command, retry: otherOperation },
    { command: remove, retry },
    { command: { ...remove, observed: [membership, third] }, retry },
    { command: { ...remove, observed: [later, membership] }, retry },
    { command: add, retry },
  ])
    await expect(
      deliverTag(db, service.selected, action),
    ).rejects.toBeDefined();
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toEqual(pending);
});

it("requires the selected membership even when the item and tag still match", async () => {
  await capture();
  const pending = await stage(add);
  const service = tagService();
  for (const command of [
    { ...add, membership: later },
    { ...add, item: "item:" + another },
    { ...add, tag: "tag:" + another },
    create,
  ])
    await expect(
      deliverTag(db, service.selected, { command, retry: pending.operation }),
    ).rejects.toThrow(changed);
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toEqual(pending);
});

it("keeps the same durable request after bad HTTP, body or terminal proof", async () => {
  const pending = await stage();
  const service = tagService();
  const action = { command: create, retry: pending.operation };
  for (const response of [
    new Response(null, { status: 401 }),
    new Response(null, { status: 202 }),
    new Response(null),
    new Response(new Uint8Array(4097)),
    new Response("{"),
    new Response(reply({ ...pending, operation: otherOperation })),
    new Response(reply(pending, { PermanentRejection: "Deleted" })),
    Response.json({
      operation: pending.operation,
      payload_hash: "a".repeat(64),
      result: "Accepted",
    }),
  ]) {
    service.post.mockResolvedValueOnce(response);
    await expect(
      deliverTag(db, service.selected, action),
    ).rejects.toBeDefined();
    expect(await read()).toEqual(pending);
  }
});

it("settles only the tag at the head of a mixed device queue", async () => {
  const pending = await stage();
  const folder = await queueFolder();
  const saved = await row(outbox(folder));
  const service = tagService();
  service.selected.binding.last_sequence++;
  service.post.mockResolvedValueOnce(new Response(reply(pending)));
  await expect(
    deliverTag(db, service.selected, {
      command: create,
      retry: pending.operation,
    }),
  ).resolves.toBe("Accepted");
  expect(await row(outbox(folder))).toEqual(saved);
  expect(await readPendingFolder(db, binding, guard)).toMatchObject({
    operation: folder,
    sequence: 2,
  });
  await expect(
    deliverTag(db, service.selected, { command: create, retry: folder }),
  ).rejects.toThrow(changed);
  await expect(
    deliverTag(db, service.selected, { command: create }),
  ).rejects.toBeInstanceOf(PendingLibraryEdit);
  expect(service.post).toHaveBeenCalledOnce();
});

it("preserves a leading archive operation on both fresh and retry choices", async () => {
  const pending = await stageArchive(db, binding, {
    item: add.item,
    target: "Archived",
    guard,
  });
  const service = tagService();
  await expect(
    deliverTag(db, service.selected, {
      command: create,
      retry: pending.operation,
    }),
  ).rejects.toThrow(changed);
  await expect(
    deliverTag(db, service.selected, { command: create }),
  ).rejects.toBeInstanceOf(PendingLibraryEdit);
  expect(service.post).not.toHaveBeenCalled();
  expect(await row(outbox(pending.operation))).toBeDefined();
});
