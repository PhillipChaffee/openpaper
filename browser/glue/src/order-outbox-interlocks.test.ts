import { expect, it, vi } from "vitest";
import * as wasm from "../../../target/browser-store/openpaper_browser";
import { binding, change, publish } from "./resource-page-fixture";
import { first, second, another, bytes } from "./archive-group-fixture";
import { reader, name } from "./article-tag-action-fixture";
import { db, guard, row, tag } from "./tag-outbox-fixture";
import { items, expected, stage, read, reply } from "./order-outbox-fixture";
import { confirmOrder, orderChoice, stageOrder } from "./order-outbox";
import { orderIntent } from "./order-intent";
import { PendingLibraryEdit } from "./archive-outbox";
import { applyResourcePage } from "./resources";
import * as tagNames from "./tag-names";
import * as storage from "./storage";

const tagged = async () =>
  publish(db, "tag", [await change(5, { command: "CreateTag", tag }, 8)]);
const other = { ...binding, local: "library:" + another };
const prepareOther = async () => {
  await storage.commitRows(db, ["library", other.local], {
    expected: 0,
    rows: [["binding", JSON.stringify(other)]],
  });
  const events: { position: number; action: string; [key: string]: unknown }[] =
    [];
  for (const id of [first, second]) {
    const position = events.length + 1;
    events.push(
      {
        position,
        action: "put",
        kind: "items",
        id,
        generation: 1,
        body: { id, text: "other" },
      },
      await change(
        (position + 1) / 2,
        { command: "Add", item: id },
        position + 1,
      ),
    );
  }
  await applyResourcePage(db, {
    binding: other,
    expectedGeneration: 0,
    expectedCursor: null,
    frame: bytes({
      version: 2,
      stream: "other",
      destination: other.remote,
      epoch: other.epoch,
      cursor: "other",
      start: 0,
      high_water: events.length,
      events,
    }),
  });
};

it.each(["eligibility", "POST"])(
  "excludes an order reservation during tag naming %s while another library can reserve",
  async (phase) => {
    await tagged();
    await prepareOther();
    const r = reader();
    const connection = await storage.openStore(db.name, guard);
    const compete = async () => {
      const [same, separate] = await Promise.allSettled([
        stageOrder(connection, binding, { items, expected, guard }),
        stageOrder(connection, other, {
          items: [second, first],
          expected: [first, second],
          guard,
        }),
      ]);
      expect(same.status).toBe("rejected");
      expect(
        same.status === "rejected" && same.reason instanceof PendingLibraryEdit,
      ).toBe(true);
      expect(separate).toMatchObject({
        status: "fulfilled",
        value: { sequence: 1 },
      });
    };
    try {
      if (phase === "eligibility") {
        const original = tagNames.readTagNames;
        r.session.mockImplementationOnce(() => {
          vi.spyOn(tagNames, "readTagNames").mockImplementationOnce(
            async (...args) => {
              await compete();
              return original(...args);
            },
          );
          return Promise.resolve(Response.json(r.live));
        });
      } else
        r.names.mockImplementationOnce(async (_, init) => {
          await compete();
          return new Response(init?.body);
        });
      expect((await r.submit(name)).confirmed).toBe(true);
      expect(await read()).toBeUndefined();
      expect((await stage()).sequence).toBe(1);
    } finally {
      connection.close();
    }
  },
);

it("excludes a name while an order is committing", async () => {
  await tagged();
  const r = reader();
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(async (...args) => {
    const result = await r.submit(name);
    expect(result.confirmed).toBe(false);
    expect(r.names).not.toHaveBeenCalled();
    return commit(...args);
  });
  expect((await stage()).sequence).toBe(1);
});

it("captures the displayed original once on an explicit retry", async () => {
  const saved = await stage();
  const original = vi.fn(() => expected).mockReturnValueOnce(items);
  await expect(
    stageOrder(db, binding, {
      items,
      retryOperation: saved.operation,
      get expected() {
        return original();
      },
      guard,
    }),
  ).rejects.toThrow();
  expect(original).toHaveBeenCalledOnce();
});

it("uses the intrinsic reply extent and ignores unrelated confirmation properties", async () => {
  const saved = await stage();
  const body = new Uint8Array(4097);
  Object.defineProperty(body, "length", { value: 1 });
  const verify = vi.spyOn(wasm, "validate_order_outcome");
  await expect(
    confirmOrder(db, binding, {
      operation: saved.operation,
      replyBytes: body,
      guard,
    }),
  ).rejects.toThrow("Oversized mutation outcome");
  expect(verify).not.toHaveBeenCalled();
  const action = Object.assign(new Uint8Array(16), {
    operation: saved.operation,
    replyBytes: reply(saved),
    guard,
  });
  Object.defineProperty(action, "unrelated", {
    enumerable: true,
    get() {
      throw Error("Unexpected field read");
    },
  });
  await expect(confirmOrder(db, binding, action)).resolves.toBe("Accepted");
  expect(verify).toHaveBeenCalledOnce();
  expect(await row("pending-order")).toBeUndefined();
});

it("rejects excess persisted fields and oversized inputs before invoking Wasm", () => {
  const validate = vi.spyOn(wasm, "validate_order_choice");
  const extra = vi.fn(() => "unused");
  const list = [...items];
  const header = {
    items,
    expected,
    sequence: 1,
    operation: "operation:" + another,
  };
  for (let index = 0; index < 4096; index++) {
    const property = { enumerable: true, get: extra };
    Object.defineProperty(list, "extra" + String(index), property);
    Object.defineProperty(header, "extra" + String(index), property);
  }
  expect(() => orderChoice(list)).toThrow();
  expect(() => orderIntent(header)).toThrow();
  expect(() => orderChoice(Array<string>(4097))).toThrow();
  expect(() => orderChoice(Array<string>(256).fill("雪".repeat(64)))).toThrow();
  expect(extra).not.toHaveBeenCalled();
  expect(validate).not.toHaveBeenCalled();
});

it("only copies enumerable ordered IDs and rejects inherited action fields", async () => {
  const source = [...items];
  Object.defineProperty(source, "hint", { value: "hidden" });
  Object.defineProperty(source, Symbol("hint"), { value: "hidden" });
  expect(Reflect.ownKeys(orderChoice(source))).toEqual([
    "0",
    "1",
    "2",
    "length",
  ]);
  const inherited = Object.create({ items }) as { items: string[] };
  await expect(
    stageOrder(db, binding, Object.assign(inherited, { expected, guard })),
  ).rejects.toThrow();
  expect(await read()).toBeUndefined();
});

it("fails closed when cross-tab coordination is unavailable", async () => {
  await tagged();
  const r = reader();
  vi.stubGlobal("navigator", {});
  await expect(stage()).rejects.toThrow("coordination is unavailable");
  expect((await r.submit(name)).confirmed).toBe(false);
  expect(r.names).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});
