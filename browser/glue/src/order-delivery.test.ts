import { afterEach, expect, it, vi } from "vitest";
import { another } from "./archive-group-fixture";
import { PendingLibraryEdit } from "./archive-outbox";
import { deliverOrder } from "./order-delivery";
import { items, expected, read, stage, reply } from "./order-outbox-fixture";
import { change, publish } from "./resource-page-fixture";
import {
  db,
  create,
  outbox,
  queueFolder,
  receipt,
  reopen,
  row,
  snapshot,
  tagService,
} from "./tag-outbox-fixture";

afterEach(() => vi.unstubAllGlobals());

const fresh = { items, expected };
const other = "operation:" + another;

it("pins both arrays before the GET and replays the lost original bytes after restart", async () => {
  const service = tagService();
  const action = { items: [...items], expected: [...expected] };
  const before = await snapshot();
  service.post.mockRejectedValueOnce(Error("response lost"));
  const sending = deliverOrder(db, service.selected, action);
  action.items.reverse();
  action.expected.reverse();
  await expect(sending).rejects.toThrow("response lost");
  await reopen();
  const original = await read();
  if (!original) throw Error("Missing order");
  expect(original).toMatchObject({ ...fresh, sequence: 1 });
  expect(service.post.mock.calls[0]?.[1]?.body).toEqual(original.bytes);
  expect(await snapshot()).toEqual(before);
  const retry = { items, retryOperation: original.operation };
  const allocate = vi.spyOn(crypto, "randomUUID");
  for (const changed of [
    { ...retry, retryOperation: other },
    { ...retry, expected: items },
    { ...retry, items: expected },
  ])
    await expect(deliverOrder(db, service.selected, changed)).rejects.toThrow();
  expect(await read()).toEqual(original);
  service.post.mockResolvedValueOnce(new Response(reply(original, "NoOp")));
  const replay = deliverOrder(db, service.selected, retry);
  retry.retryOperation = other;
  await expect(replay).resolves.toBe("NoOp");
  expect(service.post).toHaveBeenCalledTimes(2);
  expect(service.post.mock.calls[1]?.[1]?.body).toEqual(original.bytes);
  await expect(
    deliverOrder(db, service.selected, {
      ...fresh,
      retryOperation: original.operation,
    }),
  ).rejects.toThrow();
  expect(allocate).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
  expect(await row(receipt(original.operation))).toBeDefined();
  expect(await snapshot()).toEqual(before);
});

it.each([
  ["Accepted", "Accepted"],
  [{ PermanentRejection: "InvalidState" }, "RejectedInvalidState"],
  [{ PermanentRejection: "Deleted" }, "RejectedDeleted"],
] as const)(
  "settles a fresh request with verified result %o",
  async (result, outcome) => {
    const before = await snapshot();
    const service = tagService();
    service.post.mockImplementationOnce(async () => {
      const saved = await read();
      if (!saved) throw Error("Missing order");
      return new Response(reply(saved, result));
    });
    await expect(deliverOrder(db, service.selected, fresh)).resolves.toBe(
      outcome,
    );
    expect(await read()).toBeUndefined();
    expect(await snapshot()).toEqual(before);
  },
);

it("retains the reservation after invalid HTTP, frame or outcome", async () => {
  const saved = await stage();
  const service = tagService();
  const action = { ...fresh, retryOperation: saved.operation };
  const wrongCommand = (await change(5, create)).record.outcome;
  for (const response of [
    new Response(null, { status: 202 }),
    new Response(null),
    new Response("{"),
    new Response(reply({ ...saved, operation: other })),
    new Response(reply(saved, { PermanentRejection: "ChangedPayload" })),
    Response.json({ ...wrongCommand, operation: saved.operation }),
  ]) {
    service.post.mockResolvedValueOnce(response);
    await expect(
      deliverOrder(db, service.selected, action),
    ).rejects.toBeDefined();
    expect(await read()).toEqual(saved);
  }
});

it("rejects an oversized valid receipt at the transport boundary", async () => {
  const saved = await stage();
  const service = tagService();
  const action = { items, retryOperation: saved.operation };
  const body = new TextDecoder().decode(reply(saved)).padEnd(4097);
  service.post.mockResolvedValueOnce(new Response(body));
  await expect(deliverOrder(db, service.selected, action)).rejects.toThrow(
    "Article response exceeds the supported size.",
  );
  expect(await read()).toEqual(saved);
});

it("checks the durable order after the session GET", async () => {
  expect((await snapshot()).organization?.order).not.toEqual(items);
  const service = tagService();
  service.session.mockImplementationOnce(async () => {
    await publish(db, "reordered", [
      await change(5, { command: "Reorder", items }, 8),
    ]);
    return Response.json(service.live);
  });
  await expect(deliverOrder(db, service.selected, fresh)).rejects.toBeDefined();
  expect((await snapshot()).organization?.order).toEqual(items);
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("preserves another command at the queue head", async () => {
  const folder = await queueFolder();
  const original = await row(outbox(folder));
  const service = tagService();
  await expect(
    deliverOrder(db, service.selected, fresh),
  ).rejects.toBeInstanceOf(PendingLibraryEdit);
  await expect(
    deliverOrder(db, service.selected, { items, retryOperation: folder }),
  ).rejects.toThrow();
  expect(service.post).not.toHaveBeenCalled();
  expect(await row(outbox(folder))).toEqual(original);
});
