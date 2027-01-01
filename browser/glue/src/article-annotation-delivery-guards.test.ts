import { expect, it, vi } from "vitest";
import { deliverAnnotations } from "./article-annotation-delivery";
import {
  deliveryFixture,
  localNote,
} from "./article-annotation-delivery-fixture";
import { AnnotationCheckpointChanged } from "./article-annotation-store";
import {
  capabilities,
  entry,
  page,
  pause,
  second,
} from "./article-annotation-transport-fixture";

import * as storage from "./storage";

const readerClosed = "reader closed";

it("checks durable consent during the capability body, before consuming another chunk", async () => {
  const f = await deliveryFixture();
  const enabled = await f.enable();
  const pull = vi.fn(
    async (source: ReadableStreamDefaultController<Uint8Array>) => {
      if (pull.mock.calls.length > 1) {
        source.close();
        return;
      }
      await f.store.consent(enabled.generation, {
        op: "pause",
        token: f.token,
      });
      source.enqueue(new TextEncoder().encode(JSON.stringify(capabilities)));
    },
  );
  const cancel = vi.fn();
  f.service.capability.mockResolvedValueOnce(
    new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 })),
  );
  await expect(f.run()).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  expect(pull).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(f.service.posts()).toEqual([]);
});

it.each(["abort", "grant", "selection"] as const)(
  "rejects %s while preparing a late service failure",
  async (reason) => {
    const f = await deliveryFixture();
    await f.enable();
    const ready = pause(),
      release = pause();
    f.service.post.mockImplementationOnce(async () => {
      ready.finish();
      await release.pending;
      return new Response(null, { status: 413 });
    });
    const pending = f.run();
    await ready.pending;
    if (reason === "abort") f.service.controller.abort(Error(readerClosed));
    if (reason === "grant") f.service.live.grant = "changed";
    if (reason === "selection") f.service.selected.identity.library = "other";
    release.finish();
    await expect(pending).rejects.toThrow();
    expect(f.committed).not.toHaveBeenCalled();
    expect(f.model.set).not.toHaveBeenCalled();
  },
);

it("a concurrent edit on a continuation page prevents partial publication and late status", async () => {
  const f = await deliveryFixture();
  await f.enable();
  const ready = pause(),
    release = pause();
  f.service.post
    .mockResolvedValueOnce(Response.json(page))
    .mockImplementationOnce(async () => {
      ready.finish();
      await release.pending;
      return new Response(null, { status: 413 });
    });
  const pending = f.run();
  await ready.pending;
  await f.notes.change({ ...localNote, id: second });
  release.finish();
  await expect(pending).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  expect((await f.notes.read()).map((r) => r.id)).toEqual([second]);
  expect(f.committed).not.toHaveBeenCalled();
  expect(f.model.set).not.toHaveBeenCalled();
});

it("honors a durable pause during publication and never sends stale intent", async () => {
  const f = await deliveryFixture();
  await f.notes.change(localNote);
  const enabled = await f.enable();
  const publish = f.store.publish;
  vi.spyOn(f.store, "publish").mockImplementationOnce(async (...args) => {
    await f.store.consent(enabled.generation, { op: "pause", token: f.token });
    return publish(...args);
  });
  await expect(f.run()).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  expect((await f.store.read()).token).toBeNull();
  expect(f.committed).not.toHaveBeenCalled();
  expect(f.model.set).not.toHaveBeenCalled();
});

it("aborts the delivery transaction before staging its image, journal or revision", async () => {
  const f = await deliveryFixture();
  const enabled = await f.enable();
  f.model.save(entry);
  const commit = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockImplementationOnce((db, keys, change) =>
      commit(db, keys, {
        ...change,
        guard: () => {
          f.service.controller.abort(Error(readerClosed));
          change.guard?.();
        },
      }),
    );
  await expect(f.run()).rejects.toThrow(readerClosed);
  const call = writes.mock.calls[0];
  expect.assert(call);
  const [db, keys] = call;
  expect(await storage.readCheckpoint(db, keys, ["image", "journal"])).toEqual({
    generation: enabled.generation,
    values: [enabled.image, enabled.journal],
  });
  expect(f.committed).not.toHaveBeenCalled();
  expect(f.model.set).not.toHaveBeenCalled();
});

it("discards a published generation already superseded by another tab before notification", async () => {
  const f = await deliveryFixture();
  await f.notes.change(localNote);
  await f.enable();
  const publish = f.store.publish;
  vi.spyOn(f.store, "publish").mockImplementationOnce(async (...args) => {
    const saved = await publish(...args);
    await f.store.consent(saved.generation, { op: "pause", token: f.token });
    return saved;
  });
  await expect(f.run()).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  expect(f.committed).not.toHaveBeenCalled();
  expect(f.model.set).not.toHaveBeenCalled();
});

it("a reader retired in its commit notification cannot send its assignment", async () => {
  const f = await deliveryFixture();
  await f.notes.change(localNote);
  await f.enable();
  f.committed.mockImplementationOnce(() => {
    f.service.controller.abort(Error(readerClosed));
  });
  await expect(f.run()).rejects.toThrow(readerClosed);
  expect(f.model.set).not.toHaveBeenCalled();
});

it("rejects a local decision whose displayed checkpoint was changed before this pass", async () => {
  const f = await deliveryFixture();
  const enabled = await f.enable();
  await f.notes.change(localNote);
  f.model.save(entry);
  await expect(
    deliverAnnotations({
      ...f.options(enabled),
      decision: { op: "resolve", key: "stale", choice: "local" },
    }),
  ).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  expect(f.service.fetcher).not.toHaveBeenCalled();
});
