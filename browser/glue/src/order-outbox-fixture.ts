import { beforeEach } from "vitest";
import { first, second, bytes } from "./archive-group-fixture";
import { binding, change, publish } from "./resource-page-fixture";
import { db, guard } from "./tag-outbox-fixture";
import {
  stageOrder,
  readPendingOrder,
  confirmOrder,
  type OrderAction,
  type PendingOrder,
} from "./order-outbox";
const third = "item:550e8400-e29b-41d4-a716-446655440002";
const expected = [first, second, third];
const items = [third, first, second];
const read = () => readPendingOrder(db, binding, guard);
const stage = (action: OrderAction = { items, expected }) =>
  stageOrder(db, binding, { ...action, guard });
const reply = (saved: PendingOrder, result: unknown = "Accepted") => {
  const { frame } = JSON.parse(new TextDecoder().decode(saved.bytes)) as {
    frame: string;
  };
  const { payload } = JSON.parse(frame) as {
    payload: { Mutation: { payload_hash: string } };
  };
  return bytes({
    operation: saved.operation,
    payload_hash: payload.Mutation.payload_hash,
    result,
  });
};
const confirm = (pending: PendingOrder, replyBytes = reply(pending)) =>
  confirmOrder(db, binding, {
    operation: pending.operation,
    guard,
    replyBytes,
  });

beforeEach(async () => {
  let feedPosition = 2,
    typedPosition = 1;
  const capture = async (id: string) => [
    {
      position: ++feedPosition,
      action: "put",
      kind: "items",
      generation: 1,
      id,
      body: { id, text: "synthetic" },
    },
    await change(++typedPosition, { command: "Add", item: id }, ++feedPosition),
  ];
  const events = [...(await capture(second)), ...(await capture(third))];
  await publish(db, "more", [
    ...events,
    await change(
      ++typedPosition,
      { command: "SetLifecycle", items: [third], lifecycle: "Trashed" },
      ++feedPosition,
    ),
  ]);
});

export { expected, items, third, read, stage, confirm, reply };
