import { expect, it } from "vitest";
import { deliverAnnotations } from "./article-annotation-delivery";
import {
  deliveryFixture,
  localNote,
} from "./article-annotation-delivery-fixture";
import { AnnotationCheckpointChanged } from "./article-annotation-store";
import {
  article,
  assignment,
  changesRoute,
  entry,
  first,
  page,
  scope,
  second,
  setRoute,
  tombstone,
} from "./article-annotation-transport-fixture";

it("requires the exact durable enabled checkpoint before any network traffic", async () => {
  const f = await deliveryFixture();
  await expect(f.run()).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  const enabled = await f.enable();
  for (const changed of [
    { image: "" },
    { journal: "" },
    { generation: 0 },
    { token: crypto.randomUUID() },
  ])
    await expect(
      deliverAnnotations(f.options({ ...enabled, ...changed })),
    ).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  await f.store.consent(enabled.generation, { op: "pause", token: f.token });
  await expect(f.run()).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  expect(f.service.fetcher).not.toHaveBeenCalled();
});

it("publishes saved intent before sending, pulls again from zero, and skips no-op notifications", async () => {
  const f = await deliveryFixture();
  await f.notes.change(localNote);
  const enabled = await f.enable();
  const original = f.options({ ...enabled });
  original.ref = { ...original.ref };
  const result = deliverAnnotations(original);
  original.checkpoint.image = "draft";
  original.ref.item = "other";
  original.text = "wrong";
  f.committed.mockImplementation((saved) => {
    saved.image = "replacement";
  });
  expect(await result).toMatchObject({ status: "synced", conflicts: [] });
  expect(f.service.bodies()).toEqual([
    [changesRoute, { ...scope, after: 0 }],
    [setRoute, { ...scope, ...assignment, note: localNote.note }],
    [changesRoute, { ...scope, after: 0 }],
  ]);
  expect(f.committed.mock.invocationCallOrder[0]).toBeLessThan(
    f.model.set.mock.invocationCallOrder[0] ?? 0,
  );
  expect(
    f.committed.mock.calls.map(([c, changed]) => [c.generation, changed]),
  ).toEqual([
    [enabled.generation + 1, false],
    [enabled.generation + 2, false],
  ]);
  const saved = await f.store.read();
  expect(await f.run()).toEqual({
    status: "synced",
    checkpoint: saved,
    conflicts: [],
  });
  expect(f.committed).toHaveBeenCalledTimes(2);
});

it("uses every verified page before importing and applies only a proven removal", async () => {
  const f = await deliveryFixture();
  await f.enable();
  const later = { ...entry, id: second, start: 5, end: 11, revision: 2 };
  f.model.changes
    .mockReturnValueOnce(Response.json(page))
    .mockReturnValueOnce(
      Response.json({ ...scope, after: 1, entries: [later], more: false }),
    );
  expect((await f.run()).status).toBe("synced");
  expect(f.model.changes.mock.calls).toEqual([[0], [1]]);
  expect((await f.notes.read()).map((r) => r.id)).toEqual([first, second]);
  expect(f.committed.mock.calls.map(([, changed]) => changed)).toEqual([true]);
  f.model.save({ ...tombstone, revision: 3 });
  f.model.save(later);
  expect((await f.run()).status).toBe("synced");
  expect((await f.notes.read()).map((r) => r.id)).toEqual([second]);
  expect(f.model.set).not.toHaveBeenCalled();
});

it("discards an interrupted pull without exposing any partial import or raw error", async () => {
  const f = await deliveryFixture();
  const checkpoint = await f.enable();
  f.model.changes
    .mockReturnValueOnce(Response.json(page))
    .mockImplementationOnce(() => {
      throw Error("private reply");
    });
  expect(await f.run()).toEqual({ status: "retry", conflicts: [], checkpoint });
  expect(await f.notes.read()).toEqual([]);
  expect(f.committed).not.toHaveBeenCalled();
  expect(f.model.set).not.toHaveBeenCalled();
});

it("keeps an unaffected assignment moving and rejects changes to a reviewed conflict", async () => {
  const f = await deliveryFixture();
  await f.enable();
  f.model.save(entry);
  await f.run();
  await f.notes.change({
    op: "edit",
    original: await f.savedNote(),
    note: "my edit",
  });
  await f.notes.change({ ...localNote, id: second, start: 5, end: 11 });
  f.model.save({ ...entry, revision: 2, note: "their edit" });
  const review = await f.run();
  expect(review.status).toBe("pending");
  const item = review.conflicts[0];
  expect.assert(item);
  expect(item).toMatchObject({
    quote: "é",
    local: "my edit",
    remote: "their edit",
  });
  expect(f.model.set.mock.calls.map(([a]) => a.id)).toEqual([second]);
  f.model.save({ ...entry, revision: 4, note: "newer" });
  const stale = await f.run({ op: "resolve", key: item.key, choice: "local" });
  expect(stale).toEqual({
    status: "stale",
    checkpoint: review.checkpoint,
    conflicts: [],
  });
  expect(f.model.set).toHaveBeenCalledTimes(1);
  const current = await f.run();
  const choice = {
    op: "resolve",
    key: current.conflicts[0]?.key ?? "",
    choice: "local",
  } as const;
  const pending = deliverAnnotations({
    ...f.options(current.checkpoint),
    decision: choice,
  });
  Object.assign(choice, { choice: "remote" });
  expect((await pending).status).toBe("synced");
  expect(f.model.rows.get(first)).toMatchObject({
    revision: 5,
    note: "my edit",
  });
});

it("retains a local edit under a fresh ID when the reviewed service version was deleted", async () => {
  const f = await deliveryFixture();
  await f.enable();
  f.model.save(entry);
  await f.run();
  await f.notes.change({
    op: "edit",
    original: await f.savedNote(),
    note: localNote.note,
  });
  f.model.save(tombstone);
  const review = await f.run();
  expect(review.conflicts[0]).toMatchObject({
    local: localNote.note,
    remote: null,
  });
  expect(
    (
      await f.run({
        op: "resolve",
        key: review.conflicts[0]?.key ?? "",
        choice: "local",
      })
    ).status,
  ).toBe("synced");
  const assigned = f.model.set.mock.calls[0]?.[0];
  expect.assert(assigned);
  expect(assigned.id).not.toBe(first);
  expect(assigned).toMatchObject({
    expected_revision: 0,
    note: localNote.note,
  });
  expect(f.model.rows.get(first)).toEqual(tombstone);
});

it("recovers a lost set reply from a full fresh pull before sending the next edit", async () => {
  const f = await deliveryFixture();
  await f.notes.change(localNote);
  const checkpoint = await f.enable();
  f.model.set.mockImplementationOnce(() => {
    f.model.save({ ...entry, note: localNote.note });
    throw Error("private reply lost");
  });
  const failed = await f.run();
  expect(failed.status).toBe("retry");
  expect(failed.checkpoint.generation).toBe(checkpoint.generation + 1);
  await f.notes.change({
    op: "edit",
    original: await f.savedNote(),
    note: "later",
  });
  expect((await f.run()).status).toBe("synced");
  expect(
    f.model.set.mock.calls.map(([a]) => [a.expected_revision, a.note]),
  ).toEqual([
    [0, localNote.note],
    [1, "later"],
  ]);
});

it("distinguishes an ambiguous removed create and suppresses a late arrival", async () => {
  const f = await deliveryFixture();
  await f.notes.change(localNote);
  await f.enable();
  f.model.set.mockImplementationOnce(() => {
    throw Error("unknown outcome");
  });
  await f.run();
  await f.notes.change({ op: "remove", original: await f.savedNote() });
  expect(await f.run()).toMatchObject({ status: "uncertain", conflicts: [] });
  expect(f.model.set).toHaveBeenCalledTimes(1);
  f.model.save({ ...entry, note: localNote.note });
  expect((await f.run()).status).toBe("synced");
  expect(f.model.rows.get(first)).toEqual(tombstone);
});

it("bounds a busy article and resumes from zero in the next pass", async () => {
  const f = await deliveryFixture();
  await f.enable();
  const scalars = Array.from(article.text);
  const length = scalars.length;
  const spans = Array.from({ length }, (_, start) =>
    Array.from(
      { length: length - start },
      (_, i) => [start, start + i + 1] as const,
    ),
  )
    .flat()
    .filter(([s, e]) => scalars.slice(s, e).join("").trim());
  for (const [start, end] of spans.slice(0, 33))
    await f.notes.change({
      ...localNote,
      id: "annotation:" + crypto.randomUUID(),
      start,
      end,
    });
  expect((await f.run()).status).toBe("pending");
  expect(f.model.set).toHaveBeenCalledTimes(32);
  expect((await f.run()).status).toBe("synced");
  expect(f.model.set).toHaveBeenCalledTimes(33);
  expect(f.model.changes.mock.calls.every(([after]) => after === 0)).toBe(true);
});
