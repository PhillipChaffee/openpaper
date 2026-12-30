import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runFavoriteSync } from "./favorite-sync";
import { type FavoriteAssignment, favoriteStore } from "./favorite-store";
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
  binding,
  entry,
  identity,
  remote,
} from "./favorites-transport-fixture";

let fixture: Awaited<ReturnType<typeof openFavoriteSync>>;
let service: ReturnType<typeof mockFavoritesService>;
const choice = { destination: remote, epoch: identity.epoch, ...assignment };
const secondDevice = "550e8400-e29b-41d4-a716-446655440001";
const secondSelection = {
  identity: { ...identity, device: "device:" + secondDevice },
  binding: {
    ...binding,
    device: "device:" + secondDevice,
    incarnation: "incarnation:" + secondDevice,
    local: "library:" + secondDevice,
  },
  check: guard,
};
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

it("bounds the frozen assignment batch to eight and the changes batch to four pages", async () => {
  const { db, selected, store } = fixture;
  const rows = Array.from({ length: 9 }, (_, index) => reference(index + 1));
  const token = await store.enable(rows, guard);
  let sent = 0;
  let after = 0;
  service.post.mockImplementation(async (path, body) => {
    await Promise.resolve();
    if (path === setRoute) {
      const request = body as FavoriteAssignment;
      return wireReceipt({
        ...reference(request.generation),
        revision: 300 + ++sent,
        favorite: true,
      });
    }
    const entries = Array.from({ length: 64 }, (_, index) => ({
      ...reference(index + after + 100),
      revision: index + after + 1,
      favorite: false,
    }));
    const reply = wirePage(after, entries, true);
    after += 64;
    return reply;
  });
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe("partial");
  expect(service.post.mock.calls.map(([path]) => path)).toEqual([
    ...Array<string>(8).fill(setRoute),
    ...Array<string>(4).fill(changesRoute),
  ]);
  expect(service.post.mock.calls.slice(8).map(([, body]) => body)).toEqual([
    cursor(0),
    cursor(64),
    cursor(128),
    cursor(192),
  ]);
  expect(await store.pending(token, 8)).toEqual([
    { ...reference(9), expected_revision: 0, favorite: true },
  ]);
  expect((await store.view([])).after).toBe(256);
});

it("does not advance the cursor on acknowledgement while unrelated intervening writes remain in the feed", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  const intervening = { ...reference(2), revision: 4, favorite: false };
  const accepted = { ...entry, revision: 9 };
  service.post
    .mockResolvedValueOnce(wireReceipt(accepted))
    .mockImplementationOnce(async () => {
      expect((await store.view([])).after).toBe(0);
      return wirePage(0, [intervening, accepted]);
    });
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe("complete");
  expect(service.post.mock.calls.map(([path, body]) => [path, body])).toEqual([
    [setRoute, choice],
    [changesRoute, cursor(0)],
  ]);
  expect(await store.view([first, reference(2)])).toEqual({
    token,
    after: 9,
    values: [true, false],
    waiting: 0,
  });
});

it("replays the exact frozen bytes after a lost acknowledgement and defers later choices to the next pass", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  service.post.mockImplementationOnce(async () => {
    await store.choose(token, first, false, guard);
    throw Error("Lost acknowledgement");
  });
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow(
    "Lost acknowledgement",
  );
  expect(await store.pending(token, 8)).toEqual([assignment]);
  service.post
    .mockResolvedValueOnce(wireReceipt(entry))
    .mockResolvedValueOnce(wirePage(0, [entry]));
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe("partial");
  expect(service.post.mock.calls[0]?.[2]?.body).toEqual(
    service.post.mock.calls[1]?.[2]?.body,
  );
  expect(await store.pending(token, 8)).toEqual([
    { ...assignment, expected_revision: 1, favorite: false },
  ]);
  const latest = { ...entry, revision: 2, favorite: false };
  service.post
    .mockResolvedValueOnce(wireReceipt(latest))
    .mockResolvedValueOnce(wirePage(1, [latest]));
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe("complete");
  expect((await store.view([first])).values).toEqual([false]);
});

it("settles an old conflicting assignment after a second device reverses the accepted choice", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([], guard);
  await store.receive(
    token,
    { after: 0, entries: [entry], more: false },
    guard,
  );
  await store.choose(token, first, false, guard);
  const original = { ...choice, expected_revision: 1, favorite: false };
  service.post.mockRejectedValueOnce(Error("Lost"));
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow("Lost");
  const accepted = { ...entry, revision: 2, favorite: false };
  const competing = { ...entry, revision: 3 };
  const second = await openFavoriteSync(secondSelection);
  try {
    const other = await second.store.enable([], guard);
    await second.store.receive(
      other,
      { after: 0, entries: [accepted], more: false },
      guard,
    );
    await second.store.choose(other, first, true, guard);
    service.activate(second.selected.identity);
    service.post
      .mockResolvedValueOnce(wireReceipt(competing))
      .mockResolvedValueOnce(wirePage(2, [competing]));
    await expect(
      runFavoriteSync(second.db, second.selected, other),
    ).resolves.toBe("complete");
    expect((await second.store.view([first])).values).toEqual([true]);
  } finally {
    second.db.close();
  }
  service.activate(identity);
  service.post
    .mockResolvedValueOnce(wireReceipt(competing))
    .mockResolvedValueOnce(wirePage(1, [competing]));
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe("complete");
  expect(service.post.mock.calls.map(([path, body]) => [path, body])).toEqual([
    [setRoute, original],
    [setRoute, { ...choice, expected_revision: 2 }],
    [changesRoute, cursor(2)],
    [setRoute, original],
    [changesRoute, cursor(1)],
  ]);
  expect(service.post.mock.calls[0]?.[2]?.body).toEqual(
    service.post.mock.calls[3]?.[2]?.body,
  );
  expect(await store.view([first])).toEqual({
    token,
    after: 3,
    values: [true],
    waiting: 0,
  });
});

it("does not request a stale cursor advanced by another tab during session verification", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([], guard);
  const other = favoriteStore(db, selected.binding);
  service.session
    .mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(Response.json(identity))
    .mockImplementationOnce(async () => {
      await other.receive(
        token,
        { after: 0, entries: [entry], more: false },
        guard,
      );
      return Response.json(identity);
    });
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow(
    "Stale Favorites page",
  );
  expect(service.post).not.toHaveBeenCalled();
  expect(await store.view([first])).toEqual({
    token,
    after: 1,
    values: [true],
    waiting: 0,
  });
});

it("preserves multiple local choices and a later intervening tap after observing a newer remote value", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first, reference(2)], guard);
  const other = favoriteStore(db, selected.binding);
  const observed = { ...entry, revision: 14, favorite: true };
  service.post
    .mockImplementationOnce(async () => {
      await other.receive(
        token,
        { after: 0, entries: [observed], more: false },
        guard,
      );
      await other.choose(token, first, false, guard);
      await other.choose(token, reference(3), true, guard);
      return wireReceipt({ ...entry, revision: 12, favorite: false });
    })
    .mockResolvedValueOnce(
      wireReceipt({ ...reference(2), revision: 15, favorite: true }),
    )
    .mockResolvedValueOnce(
      wirePage(14, [{ ...reference(2), revision: 15, favorite: true }]),
    );
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe("partial");
  expect(service.post.mock.calls.map(([path, body]) => [path, body])).toEqual([
    [setRoute, choice],
    [setRoute, { ...choice, generation: 2 }],
    [changesRoute, cursor(14)],
  ]);
  expect(await store.pending(token, 8)).toEqual([
    { ...assignment, expected_revision: 14, favorite: false },
    { ...assignment, generation: 3 },
  ]);
  expect(await store.view([first, reference(2), reference(3)])).toEqual({
    token,
    after: 15,
    values: [false, true, true],
    waiting: 2,
  });
});

it("does not write a response to a replacement enrollment created mid-request", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  let replacement: string | undefined;
  service.post.mockImplementationOnce(async () => {
    await store.disable(token, guard);
    replacement = await store.enable([reference(2)], guard);
    return wireReceipt(entry);
  });
  await expect(runFavoriteSync(db, selected, token)).rejects.toThrow(
    "Favorites enrollment changed",
  );
  expect(service.post).toHaveBeenCalledTimes(1);
  expect(await store.view([first, reference(2)])).toEqual({
    token: replacement,
    after: 0,
    values: [null, true],
    waiting: 1,
  });
});
