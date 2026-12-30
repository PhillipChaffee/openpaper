import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runReadingPositionSync } from "./reading-position-sync";
import {
  guard,
  openPositionSync,
  reference,
  reply,
  requests,
  selector,
} from "./reading-position-sync-fixture";
import {
  assignment,
  entry,
  getRoute,
  ref,
  setRoute,
} from "./reading-position-transport-fixture";
import { identity } from "./favorites-transport-fixture";
import { readingPositionStore } from "./reading-position-store";
import { SessionRejected } from "./session";
import * as storage from "./storage";

let fixture: Awaited<ReturnType<typeof openPositionSync>>;
const enrollmentChanged = "Reading position enrollment changed";
const selectionChanged = "Library selection changed";
const sessionChanged = "Session changed";
const complete = { result: "complete", conflict: false };
const partial = { result: "partial", conflict: false };
const foreignAccount = "account:550e8400-e29b-41d4-a716-446655440001";
const original = { ...selector(ref), expected_revision: 0, offset: 0 };

beforeEach(async () => {
  fixture = await openPositionSync();
});
afterEach(() => {
  fixture.db.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("freezes the article and token before any asynchronous work", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  const options = { token, article: { ...ref } };
  const running = runReadingPositionSync(db, selected, options);
  options.token = crypto.randomUUID();
  options.article.generation = 2;
  await expect(running).resolves.toEqual(complete);
  expect(requests(service)).toEqual([[getRoute, selector(ref)]]);
  expect(await store.view(ref)).toMatchObject({ value: 0 });
  expect(await store.view(reference(2))).toMatchObject({ value: null });
});

it("rejects malformed references and initial scope or grant mismatch without any request", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  await expect(
    runReadingPositionSync(db, selected, {
      token,
      article: { ...ref, length: 0 },
    }),
  ).rejects.toBeDefined();
  const wrong = structuredClone(selected.binding);
  wrong.remote.account = foreignAccount;
  await expect(
    runReadingPositionSync(db, { ...selected, binding: wrong }, { token }),
  ).rejects.toBeInstanceOf(SessionRejected);
  const invalid = { ...selected.binding, local: "malformed" };
  await expect(
    runReadingPositionSync(db, { ...selected, binding: invalid }, { token }),
  ).rejects.toBeInstanceOf(SessionRejected);
  service.live.grant = "";
  await expect(runReadingPositionSync(db, selected, { token })).rejects.toThrow(
    "Sign in again",
  );
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("guards a changed account, binding, grant and cancellation across the first durable read", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const account = runReadingPositionSync(db, selected, { token });
  selected.identity.account = foreignAccount;
  await expect(account).rejects.toThrow(selectionChanged);
  selected.identity.account = identity.account;
  const binding = runReadingPositionSync(db, selected, { token });
  selected.binding.incarnation = "other";
  await expect(binding).rejects.toThrow(selectionChanged);
  selected.binding.incarnation = identity.epoch;
  const grant = runReadingPositionSync(db, selected, { token });
  service.live.grant = "replacement";
  await expect(grant).rejects.toThrow(sessionChanged);
  const controller = new AbortController();
  const running = runReadingPositionSync(
    db,
    { ...selected, signal: controller.signal },
    { token },
  );
  controller.abort(Error("Retired"));
  await expect(running).rejects.toThrow("Retired");
  expect(service.fetcher).not.toHaveBeenCalled();
  expect(await store.pending(token, 4)).toEqual([assignment]);
});

it("checks enrollment during initial cookie verification and before confirming returned authority", async () => {
  const { db, selected, store, service } = fixture;
  const other = readingPositionStore(db, selected.binding);
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  service.session.mockImplementationOnce(async () => {
    await other.disable(token, guard);
    return Response.json(identity);
  });
  await expect(runReadingPositionSync(db, selected, { token })).rejects.toThrow(
    enrollmentChanged,
  );
  expect(service.capability).not.toHaveBeenCalled();
  const next = await store.enable(guard);
  await store.move(next, ref, 0, guard);
  let replacement: string | undefined;
  service.post.mockImplementationOnce(async () => {
    await other.disable(next, guard);
    replacement = await other.enable(guard);
    return reply(ref, 1, 0);
  });
  await expect(
    runReadingPositionSync(db, selected, { token: next, article: ref }),
  ).rejects.toThrow(enrollmentChanged);
  expect(service.posts()).toHaveLength(1);
  expect(await store.view(ref)).toMatchObject({
    token: replacement,
    waiting: 0,
    revision: 0,
    value: null,
  });
});

it("rejects changed grants, recovered accounts and expired cookie sessions after the assignment leaves", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  service.post.mockImplementationOnce(() => {
    service.live.grant = "replacement";
    return Promise.resolve(reply(ref, 1, 0));
  });
  await expect(runReadingPositionSync(db, selected, { token })).rejects.toThrow(
    sessionChanged,
  );
  service.post.mockImplementationOnce(() => {
    service.live.identity.account = foreignAccount;
    return Promise.resolve(reply(ref, 1, 0));
  });
  await expect(
    runReadingPositionSync(db, selected, { token }),
  ).rejects.toBeInstanceOf(SessionRejected);
  service.live.identity.account = identity.account;
  service.post.mockImplementationOnce(() => {
    service.session.mockResolvedValueOnce(new Response(null, { status: 401 }));
    return Promise.resolve(reply(ref, 1, 0));
  });
  await expect(
    runReadingPositionSync(db, selected, { token }),
  ).rejects.toBeInstanceOf(SessionRejected);
  expect(requests(service)).toEqual(
    Array.from({ length: 3 }, () => [setRoute, original]),
  );
  expect(await store.pending(token, 4)).toEqual([assignment]);
  expect(await store.view(ref)).toMatchObject({ revision: 0, offset: null });
});

it("propagates enrollment read failures before service access and guards atomic persistence", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  vi.spyOn(storage, "readCheckpoint").mockRejectedValueOnce(
    Error("Storage unavailable"),
  );
  await expect(runReadingPositionSync(db, selected, { token })).rejects.toThrow(
    "Storage unavailable",
  );
  expect(service.fetcher).not.toHaveBeenCalled();
  const write = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockRejectedValueOnce(Error("Storage full"));
  await expect(runReadingPositionSync(db, selected, { token })).rejects.toThrow(
    "Storage full",
  );
  let active = true;
  selected.check = () => {
    if (!active) throw Error("Retired view");
  };
  writes.mockImplementationOnce((database, keys, change) => {
    active = false;
    return write(database, keys, change);
  });
  await expect(runReadingPositionSync(db, selected, { token })).rejects.toThrow(
    "Retired view",
  );
  expect(writes).toHaveBeenCalledTimes(2);
  expect(await store.pending(token, 4)).toEqual([assignment]);
  expect(await store.view(ref)).toMatchObject({ revision: 0, offset: null });
});

it("replays a lost response with frozen bytes and defers new desired coordinates to a later trigger", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  service.post.mockImplementationOnce(async () => {
    await store.move(token, ref, 1, guard);
    throw Error("Lost response");
  });
  await expect(
    runReadingPositionSync(db, selected, { token, article: ref }),
  ).rejects.toThrow("Lost response");
  expect(await store.pending(token, 4)).toEqual([assignment]);
  service.post.mockImplementationOnce(async () => {
    await store.move(token, ref, 2, guard);
    return reply(ref, 1, 0);
  });
  await expect(
    runReadingPositionSync(db, selected, { token, article: ref }),
  ).resolves.toEqual(partial);
  expect(service.posts()[0]?.[1]?.body).toEqual(service.posts()[1]?.[1]?.body);
  expect(await store.pending(token, 4)).toEqual([
    { ...assignment, expected_revision: 1, offset: 2 },
  ]);
  service.post.mockResolvedValueOnce(reply(ref, 2, 2));
  await expect(
    runReadingPositionSync(db, selected, { token, article: ref }),
  ).resolves.toEqual(complete);
  expect(requests(service)).toEqual([
    [setRoute, original],
    [setRoute, original],
    [setRoute, { ...original, expected_revision: 1, offset: 2 }],
  ]);
  expect(await store.view(ref)).toMatchObject({ revision: 2, value: 2 });
});

it("preserves newer authority observed during both lookup and acknowledgement", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  await store.observe(token, ref, { ...entry, revision: 2 }, guard);
  service.post.mockImplementationOnce(async () => {
    await store.observe(
      token,
      ref,
      { ...entry, revision: 4, offset: 2 },
      guard,
    );
    return reply(ref, 3, 1);
  });
  await expect(
    runReadingPositionSync(db, selected, { token, article: ref }),
  ).resolves.toEqual(complete);
  expect(await store.view(ref)).toMatchObject({ revision: 4, value: 2 });
  await store.move(token, ref, 1, guard);
  service.post.mockImplementationOnce(async () => {
    await store.observe(token, ref, { ...entry, revision: 6 }, guard);
    return reply(ref, 5, 1);
  });
  await expect(
    runReadingPositionSync(db, selected, { token, article: ref }),
  ).resolves.toEqual({ result: "complete", conflict: true });
  expect(await store.view(ref)).toMatchObject({
    waiting: 0,
    revision: 6,
    value: 0,
  });
  expect(service.posts().map(([path]) => path)).toEqual([getRoute, setRoute]);
});

it("reports a concurrent movement after an initially empty snapshot without opening a service connection", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  const read = storage.readCheckpoint;
  vi.spyOn(storage, "readCheckpoint").mockImplementationOnce(
    async (database, keys, rows) => {
      const snapshot = await read(database, keys, rows);
      await store.move(token, ref, 0, guard);
      return snapshot;
    },
  );
  await expect(
    runReadingPositionSync(db, selected, { token }),
  ).resolves.toEqual(partial);
  expect(service.fetcher).not.toHaveBeenCalled();
  expect(await store.pending(token, 4)).toEqual([assignment]);
});
