import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runFavoriteSync } from "./favorite-sync";
import {
  changesRoute,
  first,
  guard,
  mockFavoritesService,
  openFavoriteSync,
  reference,
  setRoute,
  wirePage,
  wireReceipt,
} from "./favorite-sync-fixture";
import {
  assignment,
  entry,
  identity,
  remote,
} from "./favorites-transport-fixture";
import { SessionRejected } from "./session";
import * as storage from "./storage";

let fixture: Awaited<ReturnType<typeof openFavoriteSync>>;
let service: ReturnType<typeof mockFavoritesService>;
const enrollmentChanged = "Favorites enrollment changed";
const selectChanged = "selection changed";
const choice = { destination: remote, epoch: identity.epoch, ...assignment };
const cursor = (after: number) => ({
  destination: remote,
  epoch: identity.epoch,
  after,
});

beforeEach(async () => {
  fixture = await openFavoriteSync();
  service = mockFavoritesService();
});
afterEach(() => {
  fixture.db.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("refuses disabled and replacement enrollments before any network work", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  await store.disable(token, guard);
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow(
    enrollmentChanged,
  );
  const replacement = await store.enable([reference(2)], guard);
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow(
    enrollmentChanged,
  );
  expect(service.fetcher).not.toHaveBeenCalled();
  expect(await store.view([first, reference(2)])).toEqual({
    token: replacement,
    after: 0,
    waiting: 1,
    values: [null, true],
  });
});

it("never negotiates after another tab disables enrollment during initial session verification", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  service.session.mockImplementationOnce(async () => {
    await store.disable(token, guard);
    return Response.json(identity);
  });
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow(
    enrollmentChanged,
  );
  expect(service.capabilities).not.toHaveBeenCalled();
  expect(service.post).not.toHaveBeenCalled();
});

it("never sends preferences after replacement enrollment during a session recheck", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  let replacement: string | undefined;
  service.session
    .mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(Response.json(identity))
    .mockImplementationOnce(async () => {
      await store.disable(token, guard);
      replacement = await store.enable([reference(2)], guard);
      return Response.json(identity);
    });
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow(
    enrollmentChanged,
  );
  expect(service.post).not.toHaveBeenCalled();
  expect(await store.view([first, reference(2)])).toEqual({
    token: replacement,
    after: 0,
    waiting: 1,
    values: [null, true],
  });
});

it("returns unsupported for an older service while retaining its exact pending work", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  service.capabilities.mockResolvedValueOnce(
    new Response(null, { status: 404 }),
  );
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe(
    "unsupported",
  );
  expect(service.post).not.toHaveBeenCalled();
  expect(await store.pending(token, 8)).toEqual([assignment]);
});

it("guards mutable selections and signals before and during asynchronous work", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  const stopped = new AbortController();
  stopped.abort(Error("Stopped"));
  await expect(
    runFavoriteSync(db, { ...selected, signal: stopped.signal }, token),
  ).rejects.toThrow("Stopped");
  expect(service.fetcher).not.toHaveBeenCalled();
  const opening = runFavoriteSync(db, selected, token);
  selected.binding.device = "foreign";
  await expect(opening).rejects.toThrow(selectChanged);
  expect(service.fetcher).not.toHaveBeenCalled();
  selected.binding.device = identity.device;
  service.session.mockImplementationOnce(async () => {
    await Promise.resolve();
    selected.identity.account = "foreign";
    return Response.json(identity);
  });
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow(
    selectChanged,
  );
  expect(service.post).not.toHaveBeenCalled();
  expect(await store.pending(token, 8)).toEqual([assignment]);
});

it("cancels a pending response stream and retains the original assignment", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  const controller = new AbortController();
  const cancel = vi.fn();
  let arrived = () => {};
  const started = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(source) {
        source.enqueue(new TextEncoder().encode("{"));
        arrived();
        return new Promise<void>(() => {});
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  service.post.mockResolvedValueOnce(new Response(stream));
  const stopped = expect(
    runFavoriteSync(db, { ...selected, signal: controller.signal }, token),
  ).rejects.toThrow("Stopped");
  await started;
  controller.abort(Error("Stopped"));
  await stopped;
  expect(cancel).toHaveBeenCalledOnce();
  expect(service.post).toHaveBeenCalledTimes(1);
  expect(await store.pending(token, 8)).toEqual([assignment]);
  expect((await store.view([])).after).toBe(0);
});

it("propagates rejections, offline requests, invalid frames, and recovery without erasing the choice", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  service.post.mockRejectedValueOnce(Error("Offline"));
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow("Offline");
  for (const invalid of [
    Response.json({ result: "recovery_required" }, { status: 409 }),
    Response.json({ result: "malformed" }),
    new Response(null, { status: 503 }),
  ]) {
    service.post.mockResolvedValueOnce(invalid);
    await expect(runFavoriteSync(db, selected, token)).rejects.toBeDefined();
  }
  service.post.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(runFavoriteSync(db, selected, token)).rejects.toBeInstanceOf(
    SessionRejected,
  );
  expect(service.post.mock.calls.map(([path, body]) => [path, body])).toEqual(
    Array.from({ length: 5 }, () => [setRoute, choice]),
  );
  expect(await store.pending(token, 8)).toEqual([assignment]);
  expect((await store.view([])).after).toBe(0);
});

it("stops at the first malformed page and preserves the last atomically committed cursor", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([], guard);
  const entries = Array.from({ length: 64 }, (_, index) => ({
    ...reference(index + 2),
    revision: index + 1,
    favorite: true,
  }));
  service.post
    .mockResolvedValueOnce(wirePage(0, entries, true))
    .mockResolvedValueOnce(wirePage(64, [{ ...entry, revision: 0 }]));
  await expect(runFavoriteSync(db, selected, token)).rejects.toBeDefined();
  expect(service.post.mock.calls.map(([path, body]) => [path, body])).toEqual([
    [changesRoute, cursor(0)],
    [changesRoute, cursor(64)],
  ]);
  expect(await store.view([first, reference(2)])).toEqual({
    token,
    after: 64,
    waiting: 0,
    values: [null, true],
  });
});

it("propagates a storage failure before fetching capabilities", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  db.close();
  await expect(runFavoriteSync(db, selected, token)).rejects.toBeDefined();
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("checks the active view again inside the acknowledgement transaction", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  let active = true;
  selected.check = () => {
    if (!active) throw Error("Retired view");
  };
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    (database, scope, change) => {
      active = false;
      return commit(database, scope, change);
    },
  );
  service.post.mockResolvedValueOnce(wireReceipt(entry));
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow(
    "Retired view",
  );
  expect(service.post).toHaveBeenCalledTimes(1);
  expect(await store.pending(token, 8)).toEqual([assignment]);
  expect((await store.view([])).after).toBe(0);
});

it("returns complete after a terminal page and all matching acknowledgements", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  service.post
    .mockResolvedValueOnce(wireReceipt(entry))
    .mockResolvedValueOnce(wirePage(0, [entry]));
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe("complete");
  expect(service.post.mock.calls.map(([path, body]) => [path, body])).toEqual([
    [setRoute, choice],
    [changesRoute, cursor(0)],
  ]);
  expect(await store.view([first])).toEqual({
    token,
    after: 1,
    values: [true],
    waiting: 0,
  });
});
