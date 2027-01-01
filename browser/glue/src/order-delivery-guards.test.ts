import { afterEach, expect, it, vi } from "vitest";
import * as wasm from "../../../target/browser-store/openpaper_browser";
import { another } from "./archive-group-fixture";
import { deliverOrder } from "./order-delivery";
import type { OrderAction } from "./order-outbox";
import { items, expected, read, stage, reply } from "./order-outbox-fixture";
import * as storage from "./storage";
import { db, tagService } from "./tag-outbox-fixture";

afterEach(() => vi.unstubAllGlobals());
const fresh = { items, expected };
const changed = "changed";
const foreign = "library:" + another;
const otherDevice = "device:" + another;

it("rejects malformed actions before any session or store read", async () => {
  const service = tagService();
  const reads = vi.spyOn(storage, "readCheckpoint");
  const extra = vi.fn(() => items);
  const unknownField = { get: extra, enumerable: true };
  for (const action of [
    null,
    {},
    { items },
    Object.defineProperty({ ...fresh }, "retryOperation", { value: undefined }),
    Object.defineProperty({ ...fresh }, "expected", { enumerable: false }),
    { items: [], expected },
    { items, expected: [items[0], items[0]] },
    Object.create(fresh) as unknown,
    Object.defineProperty({ ...fresh }, "extra", unknownField),
    { ...fresh, retryOperation: null },
    { ...fresh, retryOperation: undefined },
    { ...fresh, retryOperation: "" },
    { ...fresh, retryOperation: "x".repeat(65) },
    { items, retryOperation: "operation:" + another, expected: undefined },
  ]) {
    await expect(
      deliverOrder(db, service.selected, action as OrderAction),
    ).rejects.toBeDefined();
  }
  expect(extra).not.toHaveBeenCalled();
  expect(reads).not.toHaveBeenCalled();
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("ignores hidden and symbol metadata without reading their values", async () => {
  const service = tagService();
  const saved = await stage();
  const metadata = vi.fn(() => items);
  const action = Object.defineProperties(
    { items, retryOperation: saved.operation },
    {
      hidden: { get: metadata },
      [Symbol("metadata")]: { get: metadata, enumerable: true },
    },
  );
  service.post.mockResolvedValueOnce(new Response(reply(saved)));
  await expect(deliverOrder(db, service.selected, action)).resolves.toBe(
    "Accepted",
  );
  expect(metadata).not.toHaveBeenCalled();
  expect(service.post.mock.calls[0]?.[1]?.body).toEqual(saved.bytes);
});

it("bounds both orders before passing strings to the real Wasm validator", async () => {
  const service = tagService();
  const validate = vi.spyOn(wasm, "validate_order_choice");
  for (const oversized of [
    Array<string>(4097),
    Array<string>(256).fill("雪".repeat(64)),
    ["x".repeat(65536), ...items],
  ]) {
    validate.mockClear();
    await expect(
      deliverOrder(db, service.selected, { items: oversized, expected }),
    ).rejects.toThrow();
    expect(validate).not.toHaveBeenCalled();
    await expect(
      deliverOrder(db, service.selected, { items, expected: oversized }),
    ).rejects.toThrow();
    expect(validate.mock.calls).toEqual([[JSON.stringify([items, null])]]);
  }
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("checks liveness before the GET and rejects a foreign or unavailable cookie", async () => {
  const retired = tagService();
  retired.controller.abort();
  await expect(deliverOrder(db, retired.selected, fresh)).rejects.toBeDefined();
  expect(retired.fetcher).not.toHaveBeenCalled();
  const service = tagService();
  service.session.mockRejectedValueOnce(Error("offline"));
  await expect(deliverOrder(db, service.selected, fresh)).rejects.toBeDefined();
  service.live.library = foreign;
  await expect(deliverOrder(db, service.selected, fresh)).rejects.toThrow(
    "Sign in again",
  );
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it.each([
  "grant",
  "device",
  "identity",
  "view",
  "signal",
  "local",
  "incarnation",
] as const)(
  "checks the initiating %s across the session read",
  async (field) => {
    const service = tagService();
    const { selected } = service;
    service.session.mockImplementationOnce(() => {
      if (field === "grant") service.grant.csrf = "replacement";
      if (field === "device") selected.binding.device = otherDevice;
      if (field === "identity") selected.identity.library = foreign;
      if (field === "signal") selected.signal = new AbortController().signal;
      if (field === "local") selected.binding.local = foreign;
      if (field === "incarnation")
        selected.binding.incarnation = "incarnation:" + another;
      if (field === "view") selected.check = vi.fn();
      return Promise.resolve(Response.json(service.live));
    });
    await expect(deliverOrder(db, selected, fresh)).rejects.toThrow(changed);
    expect(service.post).not.toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  },
);

it("checks the selected library at reservation commit and before POST", async () => {
  const commit = storage.commitRows;
  const writes = vi.spyOn(storage, "commitRows");
  const first = tagService();
  writes.mockImplementationOnce((store, where, action) => {
    first.selected.binding.remote.library = foreign;
    return commit(store, where, action);
  });
  await expect(deliverOrder(db, first.selected, fresh)).rejects.toThrow(
    changed,
  );
  expect(first.post).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
  const second = tagService();
  writes.mockImplementationOnce(async (store, where, action) => {
    const result = await commit(store, where, action);
    second.selected.binding.remote.library = foreign;
    return result;
  });
  await expect(deliverOrder(db, second.selected, fresh)).rejects.toThrow(
    changed,
  );
  expect(second.post).not.toHaveBeenCalled();
  expect(await read()).toMatchObject({ ...fresh, sequence: 1 });
});

it("stops reading a receipt when the grant changes between chunks", async () => {
  const saved = await stage();
  const service = tagService();
  const action = { items, retryOperation: saved.operation };
  const body = reply(saved);
  const original = service.grant.csrf;
  const cancel = vi.fn();
  const pull = vi
    .fn<(controller: ReadableStreamDefaultController<Uint8Array>) => void>()
    .mockImplementationOnce((controller) => {
      service.grant.csrf = "temporary";
      controller.enqueue(body.subarray(0, 1));
    })
    .mockImplementationOnce((controller) => {
      service.grant.csrf = original;
      controller.enqueue(body.subarray(1));
      controller.close();
    });
  service.post.mockResolvedValueOnce(
    new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 })),
  );
  await expect(deliverOrder(db, service.selected, action)).rejects.toThrow(
    "Session changed.",
  );
  expect(pull).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
  expect(await read()).toEqual(saved);
});

it("keeps pending work across retirement until the guarded receipt commits", async () => {
  const saved = await stage();
  const action = { ...fresh, retryOperation: saved.operation };
  const service = tagService();
  service.post.mockImplementationOnce(() => {
    service.grant.csrf = "replacement";
    return Promise.resolve(new Response(reply(saved)));
  });
  await expect(deliverOrder(db, service.selected, action)).rejects.toThrow(
    changed,
  );
  expect(await read()).toEqual(saved);
  const next = tagService();
  const commit = storage.commitRows;
  const writes = vi.spyOn(storage, "commitRows");
  next.post.mockResolvedValueOnce(new Response(reply(saved)));
  writes.mockImplementationOnce((store, where, write) => {
    next.selected.identity.device = otherDevice;
    return commit(store, where, write);
  });
  await expect(deliverOrder(db, next.selected, action)).rejects.toThrow(
    changed,
  );
  expect(await read()).toEqual(saved);
  const last = tagService();
  last.post.mockImplementationOnce(() => {
    last.selected.binding.last_sequence++;
    return Promise.resolve(new Response(reply(saved)));
  });
  writes.mockImplementationOnce(async (store, where, write) => {
    const result = await commit(store, where, write);
    last.controller.abort();
    return result;
  });
  await expect(deliverOrder(db, last.selected, action)).resolves.toBe(
    "Accepted",
  );
  expect(await read()).toBeUndefined();
});
