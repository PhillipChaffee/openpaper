import { expect, it, vi } from "vitest";
import { articleHighlightStore } from "./article-highlight-store";
import { listResourceSnapshot } from "./resources";
import * as storage from "./storage";
import {
  db,
  store,
  binding,
  ref,
  text,
  guard,
  checkpoint,
  add,
  later,
  edit,
  row,
  collision,
} from "./article-highlight-store-fixture";

it("merges concurrent independent writes and rejects competing edits to the same revision", async () => {
  const other = articleHighlightStore(db, binding, ref, text, guard);
  await Promise.all([store.change(add), other.change(later)]);
  expect(await store.read()).toHaveLength(2);
  const choices = await Promise.allSettled([
    store.change(edit),
    other.change({ ...edit, note: "another" }),
  ]);
  expect(choices.map(({ status }) => status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect((await other.read())[0]?.revision).toBe(2);
});

it("rejects liveness lost before or during a read and inside publication", async () => {
  let active = true;
  const fence = vi.fn(() => {
    if (!active) throw Error(collision);
  });
  const selected = articleHighlightStore(db, binding, ref, text, fence);
  const realRead = storage.readCheckpoint;
  const reads = vi.spyOn(storage, "readCheckpoint");
  active = false;
  await expect(selected.read()).rejects.toThrow(collision);
  expect(reads).not.toHaveBeenCalled();
  active = true;
  reads.mockImplementationOnce(async (...args) => {
    const result = await realRead(...args);
    active = false;
    return result;
  });
  await expect(selected.read()).rejects.toThrow(collision);
  active = true;
  const realCommit = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockImplementationOnce((...args) => {
      active = false;
      return realCommit(...args);
    });
  await expect(selected.change(add)).rejects.toThrow(collision);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(await checkpoint()).toEqual({ generation: 0, values: [undefined] });
  active = true;
  expect(await selected.change(add)).toEqual([row]);
});

it("does not retry denied writes but bounds generation-contention retries and permits recovery", async () => {
  await store.change(add);
  const actual = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockRejectedValueOnce(new DOMException("Denied", "QuotaExceededError"));
  const saved = await checkpoint();
  await expect(store.change(later)).rejects.toBeDefined();
  expect(writes).toHaveBeenCalledTimes(1);
  expect(await checkpoint()).toEqual(saved);
  writes.mockClear();
  writes.mockImplementation(async (database, keys, change) => {
    await actual(database, keys, {
      expected: change.expected,
      rows: change.rows.map(([key]) => [key, saved.values[0]]),
    });
    return actual(database, keys, change);
  });
  await expect(store.change(later)).rejects.toThrow(collision);
  expect(writes).toHaveBeenCalledTimes(4);
  expect(await store.read()).toEqual([row]);
  writes.mockRestore();
  expect(await store.change(later)).toHaveLength(2);
});

it("propagates an interrupted checkpoint without retrying or publishing", async () => {
  const saved = await checkpoint();
  const reads = vi
    .spyOn(storage, "readCheckpoint")
    .mockRejectedValueOnce(Error(collision));
  const writes = vi.spyOn(storage, "commitRows");
  await expect(store.change(add)).rejects.toThrow(collision);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(writes).not.toHaveBeenCalled();
  expect(await checkpoint()).toEqual(saved);
  expect(await store.change(add)).toEqual([row]);
});

it("rejects a write when the real IndexedDB transaction denies staging it", async () => {
  await store.change(add);
  const saved = await checkpoint();
  const writes = vi.spyOn(storage, "commitRows");
  const denied = vi
    .spyOn(IDBObjectStore.prototype, "put")
    .mockImplementationOnce(() => {
      throw new DOMException("Denied", "QuotaExceededError");
    });
  await expect(store.change(later)).rejects.toMatchObject({
    name: "QuotaExceededError",
  });
  expect(denied).toHaveBeenCalledTimes(1);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(await checkpoint()).toEqual(saved);
  expect(await store.change(later)).toHaveLength(2);
});

it("reads the library and highlight image in one transaction tied to their database", async () => {
  await store.change(add);
  const other = await storage.openStore("other-" + crypto.randomUUID(), guard);
  try {
    const transactions = vi.spyOn(db, "transaction");
    const tx = db.transaction(["rows", "revisions"]);
    const [library, highlights] = await Promise.all([
      listResourceSnapshot(db, binding, tx),
      store.read(tx),
    ]);
    expect(transactions).toHaveBeenCalledOnce();
    expect(library.summaries).toEqual([]);
    expect(highlights).toEqual([row]);
    const foreign = other.transaction(["rows", "revisions"]);
    await expect(store.read(foreign)).rejects.toThrow(
      "Checkpoint database changed",
    );
  } finally {
    other.close();
  }
});

it("pins the reviewed row and retries an edit across an unrelated addition", async () => {
  await store.change(add);
  const action = structuredClone(edit);
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(async (...args) => {
    await store.change(later);
    return commit(...args);
  });
  const pending = store.change(action);
  action.original.note = "different version";
  expect(await pending).toEqual([
    { ...row, revision: 2, note: edit.note },
    expect.objectContaining({ id: later.id }),
  ]);
});
