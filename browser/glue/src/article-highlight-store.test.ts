import { expect, it } from "vitest";
import type { HighlightAction } from "./article-highlight-store";
import { articleHighlightStore } from "./article-highlight-store";
import * as storage from "./storage";
import {
  db,
  store,
  binding,
  ref,
  text,
  guard,
  checkpoint,
  overwrite,
  scope,
  first,
  second,
  alternate,
  incarnation,
  digest,
  add,
  later,
  edit,
  row,
} from "./article-highlight-store-fixture";

it("stores only the opaque image and derives sorted exact scalar quotes after reopening", async () => {
  expect(await store.read()).toEqual([]);
  expect(await checkpoint()).toEqual({ generation: 0, values: [undefined] });
  await store.change(later);
  const result = await store.change(add);
  expect(result).toEqual([
    row,
    { id: second, revision: 1, start: 12, end: 18, quote: "repeat", note: "" },
  ]);
  const saved = await checkpoint();
  expect(saved.generation).toBe(2);
  expect(saved.values[0]).toEqual(expect.any(String));
  expect(saved.values[0]).not.toContain("repeat");
  const reopened = articleHighlightStore(
    db,
    { ...binding, last_sequence: 89 },
    ref,
    text,
    guard,
  );
  expect(await reopened.read()).toEqual(result);
  expect(await checkpoint()).toEqual(saved);
  const updated = await reopened.change(edit);
  expect(updated[0]).toEqual({ ...row, note: "updated", revision: 2 });
  const [original, other] = updated;
  expect.assert(original);
  expect.assert(other);
  expect(await reopened.change({ ...edit, original })).toEqual(updated);
  const cleared = { ...row, revision: 3, note: "" };
  expect(await reopened.change({ ...edit, original, note: "" })).toEqual([
    cleared,
    other,
  ]);
  await reopened.change({ op: "remove", original: cleared });
  expect(await reopened.change({ op: "remove", original: other })).toEqual([]);
  expect(await reopened.read()).toEqual([]);
  expect((await checkpoint()).values[0]).toEqual(expect.any(String));
});

it("isolates the image by every confirmed scope component and verified article revision", async () => {
  await store.change(add);
  for (const other of [
    { ...binding, local: "library:" + alternate },
    {
      ...binding,
      remote: { ...binding.remote, server: "server:" + alternate },
    },
    {
      ...binding,
      remote: { ...binding.remote, account: "account:" + alternate },
    },
    {
      ...binding,
      remote: { ...binding.remote, library: "library:" + alternate },
    },
    { ...binding, epoch: incarnation + alternate },
    { ...binding, device: "device:" + alternate },
    { ...binding, incarnation: incarnation + alternate },
  ]) {
    expect(
      await articleHighlightStore(db, other, ref, text, guard).read(),
    ).toEqual([]);
  }
  for (const other of [
    { ...ref, item: "item:" + alternate },
    { ...ref, generation: 2 },
  ]) {
    expect(
      await articleHighlightStore(db, binding, other, text, guard).read(),
    ).toEqual([]);
  }
  const changed = text + "!";
  expect(
    await articleHighlightStore(
      db,
      binding,
      { ...ref, digest: await digest(changed) },
      changed,
      guard,
    ).read(),
  ).toEqual([]);
  expect(() =>
    articleHighlightStore(db, binding, ref, changed, guard),
  ).toThrow();
  expect(await store.read()).toEqual([row]);
});

it("validates and pins the selected reference, replica and action before any asynchronous work", async () => {
  const selected = structuredClone(binding);
  const reference = { ...ref };
  const pinned = articleHighlightStore(db, selected, reference, text, guard);
  const proposed = { ...add };
  const pending = pinned.change(proposed);
  selected.remote.account = "account:" + alternate;
  reference.generation++;
  Object.assign(proposed, { note: "changed", start: 0 });
  expect(await pending).toEqual([row]);
  expect(await store.read()).toEqual([row]);
  for (const invalid of [
    { ...ref, generation: 0 },
    { ...ref, generation: 1.5 },
    { ...ref, digest: ref.digest.toUpperCase() },
    { ...ref, extra: undefined },
  ]) {
    expect(() =>
      articleHighlightStore(db, binding, invalid, text, guard),
    ).toThrow();
  }
  const invalidText = "\ud800";
  const matchingReplacement = { ...ref, digest: await digest(invalidText) };
  expect(() =>
    articleHighlightStore(db, binding, matchingReplacement, invalidText, guard),
  ).toThrow();
});

it("rejects malformed transitions and stale edits while preserving overlapping selections", async () => {
  await store.change(add);
  const overlap = { ...later, start: 0, end: 4 };
  await expect(store.change(overlap)).resolves.toEqual([
    { id: second, revision: 1, start: 0, end: 4, quote: "😀 re", note: "" },
    row,
  ]);
  const saved = await checkpoint();
  for (const invalid of [
    { ...add, start: 4 },
    { ...add, id: "annotation:550e8400-e29b-41d4-a716-446655440003" },
    { ...add, note: "\udc00" },
    { ...edit, extra: undefined },
    { ...edit, note: 42 },
    { ...edit, note: new Date(0) },
    { ...edit, [Symbol("extra")]: "unexpected" },
    Object.defineProperty({ ...edit }, "extra", { value: "hidden" }),
    { op: "show" },
    { ...edit, original: { ...row, revision: 2 } },
    { ...edit, original: { ...row, start: 12, end: 18 } },
    { ...edit, original: { ...row, quote: "wrong" } },
    { op: "remove", id: first, revision: 1 },
  ]) {
    await expect(
      store.change(invalid as HighlightAction),
    ).rejects.toBeDefined();
    expect(await checkpoint()).toEqual(saved);
  }
  await store.change(edit);
  await expect(store.change(edit)).rejects.toBeDefined();
  await expect(
    store.change({ op: "remove", original: row }),
  ).rejects.toBeDefined();
  expect((await store.read())[1]).toEqual({
    ...row,
    revision: 2,
    note: edit.note,
  });
});

it("rejects a missing or corrupt image and recovers only when the checked state is repaired", async () => {
  await store.change(add);
  const good = (await checkpoint()).values[0] as string;
  const parsed = JSON.parse(good) as { records: object[] };
  for (const damaged of [
    undefined,
    "",
    null,
    5,
    "{broken}",
    good.replace(ref.item, "item:" + alternate),
    JSON.stringify({ ...parsed, records: [{}] }),
    good.replace('"note":"', '"note":"\ud800'),
  ]) {
    await overwrite(damaged);
    const saved = await checkpoint();
    await expect(store.read()).rejects.toBeDefined();
    await expect(store.change(later)).rejects.toBeDefined();
    expect(await checkpoint()).toEqual(saved);
  }
  await storage.commitRows(db, scope, {
    expected: (await checkpoint()).generation,
    rows: [],
    remove: ["image"],
  });
  await expect(store.read()).rejects.toBeDefined();
  await overwrite(good);
  expect(await store.read()).toEqual([row]);
  expect(await store.change(later)).toHaveLength(2);
});

it("rejects unexpected or damaged generations without replacing a row", async () => {
  await store.change(add);
  for (const generation of [
    0,
    -1,
    0.5,
    "1",
    Number.MAX_SAFE_INTEGER + 1,
    null,
  ]) {
    const tx = db.transaction("revisions", "readwrite");
    tx.objectStore("revisions").put(generation, scope);
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => {
        resolve();
      };
    });
    await expect(store.read()).rejects.toBeDefined();
    await expect(store.change(later)).rejects.toBeDefined();
  }
});
