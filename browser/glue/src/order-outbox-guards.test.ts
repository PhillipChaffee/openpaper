import { expect, it, vi } from "vitest";
import { first, second, another } from "./archive-group-fixture";
import { binding, change, publish } from "./resource-page-fixture";
import { readPendingFolder } from "./folder-outbox";
import { confirmOrder, stageOrder } from "./order-outbox";
import { reader, name, make } from "./article-tag-action-fixture";
import {
  tag,
  db,
  scope,
  guard,
  outbox,
  receipt,
  row,
  queueFolder,
} from "./tag-outbox-fixture";
import {
  expected,
  items,
  third,
  read,
  stage,
  confirm,
  reply,
} from "./order-outbox-fixture";
import { PendingLibraryEdit } from "./archive-outbox";
import { confirmedScope } from "./confirmed";
import * as storage from "./storage";

const marker = "pending-order";
const write = async (rows: [string, unknown][], remove: string[] = []) =>
  storage.commitRows(db, scope, {
    expected: (await storage.readCheckpoint(db, scope, [])).generation,
    rows,
    remove,
  });
const folder = () => readPendingFolder(db, binding, guard);

it("requires both independent order sequences even when the frozen receipt and POST agree", async () => {
  const saved = await stage();
  const header = {
    items,
    expected,
    operation: saved.operation,
    sequence: saved.sequence,
  };
  expect(await row(marker)).toEqual(header);
  for (const damaged of [
    null,
    {},
    { ...header, name: "extra" },
    { ...header, sequence: 0 },
    { ...header, sequence: 2 ** 32 },
    { ...header, expected: [second, first, third] },
    { ...header, items: [second, third, first] },
    { ...header, operation: "operation:" + another },
    { ...header, expected: Array<string>(4097) },
    { ...header, expected: items },
    { ...header, sequence: 0.5 },
  ]) {
    await write([[marker, damaged]]);
    await expect(read()).rejects.toBeDefined();
    await expect(confirm(saved)).rejects.toBeDefined();
    await expect(folder()).rejects.toBeDefined();
    expect(await row(outbox(saved.operation))).toBeDefined();
  }
  await write([
    [marker, header],
    ["pending-tag", {}],
  ]);
  await expect(read()).rejects.toThrow();
  await write([], [marker, "pending-tag"]);
  await expect(folder()).rejects.toBeDefined();
  await expect(stage()).rejects.toBeInstanceOf(PendingLibraryEdit);
});

it("refuses missing, cross-bound, altered or oversized request and receipt rows", async () => {
  const saved = await stage();
  const key = outbox(saved.operation),
    proof = receipt(saved.operation);
  const original = (await row(key)) as {
    destination: typeof binding.remote;
    hash: string;
    bytes: Uint8Array;
  };
  const image = (await row(proof)) as { revision: bigint; bytes: Uint8Array };
  for (const [field, value] of [
    [
      key,
      {
        ...original,
        destination: { ...binding.remote, library: "library:" + another },
      },
    ],
    [key, { ...original, hash: "changed" }],
    [key, { ...original, bytes: new Uint8Array(1048577) }],
    [proof, { ...image, bytes: image.bytes.subarray(1) }],
    [proof, { ...image, revision: 2n ** 64n + 1n }],
    [proof, { ...image, bytes: new Uint8Array(3145729) }],
  ] as const) {
    const before = await row(field);
    await write([[field, value]]);
    await expect(read()).rejects.toBeDefined();
    await expect(confirm(saved)).rejects.toBeDefined();
    await write([[field, before]]);
  }
  await write([], [proof]);
  await expect(read()).rejects.toBeDefined();
  await write([[proof, image]], [key]);
  await expect(read()).rejects.toBeDefined();
  await expect(stage()).rejects.toBeInstanceOf(PendingLibraryEdit);
});

it("halts on an orphan or a gap behind an otherwise valid order", async () => {
  const saved = await stage();
  const early = await queueFolder(),
    later = await queueFolder();
  expect(await read()).toEqual(saved);
  const orphan = outbox("operation:" + another);
  await write([[orphan, await row(outbox(later))]]);
  await expect(read()).rejects.toBeDefined();
  await write([], [orphan, outbox(early)]);
  await expect(confirm(saved)).rejects.toThrow("sequence gap");
  await expect(folder()).rejects.toThrow("sequence gap");
});

it("rechecks first-name eligibility when an order arrives during the session GET", async () => {
  await publish(db, "tag", [await change(5, { command: "CreateTag", tag }, 8)]);
  const r = reader();
  r.session.mockImplementationOnce(async () => {
    const saved = await stage();
    await write([], [outbox(saved.operation)]);
    return Response.json(r.live);
  });
  expect((await r.submit(name)).confirmed).toBe(false);
  expect(r.names).not.toHaveBeenCalled();
  expect((await r.submit(make)).confirmed).toBe(false);
  expect(r.post).not.toHaveBeenCalled();
  expect(await row(marker)).toBeDefined();
});

it("rolls back the entire reservation after an interrupted write", async () => {
  const before = await storage.readCheckpoint(db, scope, ["binding", "state"]);
  const commit = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockImplementationOnce((store, where, action) =>
      commit(store, where, {
        ...action,
        rows: [...action.rows, ["uncloneable", guard]],
      }),
    );
  await expect(stage()).rejects.toBeDefined();
  const { operation } = writes.mock.calls[0]?.[2].rows.find(
    ([key]) => key === marker,
  )?.[1] as { operation: string };
  expect(await row(receipt(operation))).toBeUndefined();
  expect(await row(outbox(operation))).toBeUndefined();
  expect(await storage.readCheckpoint(db, scope, ["binding", "state"])).toEqual(
    before,
  );
  expect(await read()).toBeUndefined();
});

it("keeps the verified work when its confirmation context retires", async () => {
  const saved = await stage();
  let active = true;
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    (store, where, action) => {
      active = false;
      return commit(store, where, action);
    },
  );
  await expect(
    confirmOrder(db, binding, {
      operation: saved.operation,
      replyBytes: reply(saved),
      guard: () => {
        if (!active) throw Error("retired");
      },
    }),
  ).rejects.toThrow("retired");
  expect(await read()).toEqual(saved);
});

it("checks the cursor before passing the resource image into Wasm", async () => {
  const resourceScope = ["resources-v2", ...confirmedScope(binding)];
  for (const cursor of [
    "x".repeat(513),
    "contains space",
    "é",
    "x\n",
    "\u007f",
  ]) {
    const { generation } = await storage.readCheckpoint(db, resourceScope, []);
    await storage.commitRows(db, resourceScope, {
      expected: generation,
      rows: [["cursor", cursor]],
    });
    await expect(stage()).rejects.toThrow(/checkpoint/i);
  }
  expect(await read()).toBeUndefined();
});

it("keeps pending work scoped to the selected library and device", async () => {
  const other = { ...binding, local: "library:" + another };
  const otherScope = ["library", other.local];
  await storage.commitRows(db, otherScope, {
    expected: 0,
    rows: [
      ["binding", JSON.stringify(other)],
      [marker, {}],
    ],
  });
  const saved = await stage();
  await expect(
    stageOrder(db, other, { items, expected, guard }),
  ).rejects.toBeInstanceOf(PendingLibraryEdit);
  await expect(
    confirmOrder(db, other, {
      operation: saved.operation,
      replyBytes: reply(saved),
      guard,
    }),
  ).rejects.toBeDefined();
  expect(await read()).toEqual(saved);
});
