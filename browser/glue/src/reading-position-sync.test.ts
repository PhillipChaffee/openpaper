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
import { capability } from "./favorites-transport-fixture";
import { SessionRejected } from "./session";

let fixture: Awaited<ReturnType<typeof openPositionSync>>;
const complete = { result: "complete", conflict: false };
const partial = { result: "partial", conflict: false };
const unsupported = { result: "unsupported", conflict: false };
const enrollmentChanged = "Reading position enrollment changed";

beforeEach(async () => {
  fixture = await openPositionSync();
});
afterEach(() => {
  fixture.db.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("refuses missing, disabled and replaced consent and skips all network on an empty enrollment", async () => {
  const { db, selected, store, service } = fixture;
  await expect(
    runReadingPositionSync(db, selected, {
      token: crypto.randomUUID(),
      article: ref,
    }),
  ).rejects.toThrow(enrollmentChanged);
  const token = await store.enable(guard);
  await expect(
    runReadingPositionSync(db, selected, { token }),
  ).resolves.toEqual(complete);
  await store.disable(token, guard);
  await expect(
    runReadingPositionSync(db, selected, { token, article: ref }),
  ).rejects.toThrow(enrollmentChanged);
  await store.enable(guard);
  await expect(runReadingPositionSync(db, selected, { token })).rejects.toThrow(
    enrollmentChanged,
  );
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("fetches only the selected position and preserves zero, absence and earlier coordinates without uploads", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  service.post.mockResolvedValueOnce(reply(ref, 0, null));
  await expect(
    runReadingPositionSync(db, selected, { token, article: ref }),
  ).resolves.toEqual(complete);
  expect(await store.view(ref)).toMatchObject({
    revision: 0,
    offset: null,
    value: null,
  });
  await store.observe(token, ref, { ...entry, offset: 2 }, guard);
  service.post.mockResolvedValueOnce(reply(ref, 2, 0));
  await expect(
    runReadingPositionSync(db, selected, { token, article: ref }),
  ).resolves.toEqual(complete);
  expect(await store.view(ref)).toMatchObject({
    revision: 2,
    offset: 0,
    value: 0,
  });
  expect(await store.pending(token, 4)).toEqual([]);
  expect(requests(service)).toEqual([
    [getRoute, selector(ref)],
    [getRoute, selector(ref)],
  ]);
});

it("prefers the exact reference outside the first four and sends only four frozen movements", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  const rows = Array.from({ length: 6 }, (_, index) => reference(index + 1));
  for (const row of rows) await store.move(token, row, 0, guard);
  const active = reference(6);
  const sent = [active, ref, reference(2), reference(3)];
  for (const row of sent) service.post.mockResolvedValueOnce(reply(row, 1, 0));
  await expect(
    runReadingPositionSync(db, selected, { token, article: active }),
  ).resolves.toEqual(partial);
  expect(requests(service)).toEqual(
    sent.map((row) => [
      setRoute,
      { ...selector(row), expected_revision: 0, offset: 0 },
    ]),
  );
  expect(await store.pending(token, 4)).toEqual(
    [reference(4), reference(5)].map((row) => ({
      ...row,
      expected_revision: 0,
      offset: 0,
    })),
  );
});

it("gets the open article before a stale older assignment and stops without losing queued work", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const active = reference(2);
  await store.move(token, reference(3), 1, guard);
  service.post
    .mockResolvedValueOnce(reply(active, 1, 0))
    .mockResolvedValueOnce(new Response(null, { status: 409 }));
  await expect(
    runReadingPositionSync(db, selected, { token, article: active }),
  ).rejects.toThrow("409");
  expect(requests(service)).toEqual([
    [getRoute, selector(active)],
    [setRoute, { ...selector(ref), expected_revision: 0, offset: 0 }],
  ]);
  expect(await store.view(active)).toMatchObject({ revision: 1, offset: 0 });
  expect(await store.pending(token, 4)).toEqual([
    assignment,
    { ...reference(3), expected_revision: 0, offset: 1 },
  ]);
});

it("commits the preferred movement before an unrelated older reference is rejected", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  const active = reference(2);
  await store.move(token, ref, 0, guard);
  await store.move(token, active, 1, guard);
  service.post
    .mockResolvedValueOnce(reply(active, 1, 1))
    .mockResolvedValueOnce(new Response(null, { status: 409 }));
  await expect(
    runReadingPositionSync(db, selected, { token, article: active }),
  ).rejects.toThrow("409");
  expect(requests(service)).toEqual([
    [setRoute, { ...selector(active), expected_revision: 0, offset: 1 }],
    [setRoute, { ...selector(ref), expected_revision: 0, offset: 0 }],
  ]);
  expect(await store.view(active)).toMatchObject({ revision: 1, value: 1 });
  expect(await store.pending(token, 4)).toEqual([assignment]);
});

it("propagates only the selected assignment's conflict and does not issue a redundant lookup", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  const active = reference(2);
  await store.move(token, ref, 2, guard);
  await store.move(token, active, 2, guard);
  service.post
    .mockResolvedValueOnce(reply(active, 1, 0))
    .mockResolvedValueOnce(reply(ref, 1, 2));
  await expect(
    runReadingPositionSync(db, selected, { token, article: active }),
  ).resolves.toEqual({ result: "complete", conflict: true });
  expect(await store.view(active)).toMatchObject({ revision: 1, value: 0 });
  await store.move(token, ref, 1, guard);
  service.post
    .mockResolvedValueOnce(reply(active, 1, 0))
    .mockResolvedValueOnce(reply(ref, 2, 0));
  await expect(
    runReadingPositionSync(db, selected, { token, article: active }),
  ).resolves.toEqual(complete);
  expect(service.posts().map(([path]) => path)).toEqual([
    setRoute,
    setRoute,
    getRoute,
    setRoute,
  ]);
  expect(await store.view(ref)).toMatchObject({ revision: 2, value: 0 });
});

it("retains work and returns unsupported for an older capability document", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  service.capability.mockResolvedValueOnce(Response.json(capability));
  await expect(
    runReadingPositionSync(db, selected, { token, article: ref }),
  ).resolves.toEqual(unsupported);
  expect(service.post).not.toHaveBeenCalled();
  expect(await store.pending(token, 4)).toEqual([assignment]);
});

it("rejects spurious, stale, absent, unauthorized and recovery replies without retrying or consuming work", async () => {
  const { db, selected, store, service } = fixture;
  const token = await store.enable(guard);
  await store.move(token, ref, 0, guard);
  const invalid = [
    reply(reference(2), 1, 0),
    reply(ref, 0, null),
    reply(ref, 1, 3),
    Response.json({ private: true }),
    new Response(null, { status: 409 }),
  ];
  for (const response of invalid) {
    service.post.mockResolvedValueOnce(response);
    await expect(
      runReadingPositionSync(db, selected, { token, article: ref }),
    ).rejects.toBeDefined();
  }
  service.post.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(
    runReadingPositionSync(db, selected, { token }),
  ).rejects.toBeInstanceOf(SessionRejected);
  service.post.mockRejectedValueOnce(Error("Offline"));
  await expect(runReadingPositionSync(db, selected, { token })).rejects.toThrow(
    "Offline",
  );
  expect(service.posts()).toHaveLength(7);
  expect(await store.pending(token, 4)).toEqual([assignment]);
});
