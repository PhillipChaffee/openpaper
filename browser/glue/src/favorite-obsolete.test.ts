import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runFavoriteSync } from "./favorite-sync";
import {
  changesRoute,
  first,
  guard,
  mockFavoritesService,
  openFavoriteSync,
  setRoute,
  wirePage,
  wireReceipt,
} from "./favorite-sync-fixture";
import { assignment, identity, remote } from "./favorites-transport-fixture";

let fixture: Awaited<ReturnType<typeof openFavoriteSync>>;
let service: ReturnType<typeof mockFavoritesService>;
const localOnly = "local-only";
const scope = { destination: remote, epoch: identity.epoch };
const obsolete = {
  ...scope,
  error: "favorite_obsolete",
  status: 404,
  ...first,
};
const ref = (index: number) => ({
  item: first.item.slice(0, -2) + String(index).padStart(2, "0"),
  generation: 1,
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

it("retires only proven obsolete work across bounded passes while pulling and uploading live stars", async () => {
  const { db, selected, store } = fixture;
  const dead = Array.from({ length: 9 }, (_, index) => ref(index));
  const live = ref(9);
  const incoming = { ...ref(10), favorite: true, revision: 1 };
  const accepted = { ...live, favorite: true, revision: 2 };
  const token = await store.enable([...dead, live], guard);
  for (const row of dead.slice(0, 8)) {
    service.post.mockResolvedValueOnce(
      Response.json({ ...obsolete, ...row }, { status: 404 }),
    );
  }
  service.post.mockResolvedValueOnce(wirePage(0, [incoming]));
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe("partial");
  expect(service.post).toHaveBeenCalledTimes(9);
  expect(await store.view([first, ref(10)])).toEqual({
    token,
    after: 1,
    waiting: 2,
    values: [true, true],
  });
  service.post
    .mockResolvedValueOnce(
      Response.json({ ...obsolete, ...ref(8), status: 409 }, { status: 409 }),
    )
    .mockResolvedValueOnce(wireReceipt(accepted))
    .mockResolvedValueOnce(wirePage(1, [accepted]));
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe(localOnly);
  expect(
    service.post.mock.calls.slice(-2).map(([path, body]) => [path, body]),
  ).toEqual([
    [setRoute, { ...scope, ...assignment, ...live }],
    [changesRoute, { ...scope, after: 1 }],
  ]);
  expect(await store.pending(token, 8)).toEqual([]);
  await store.choose(token, first, false, guard);
  service.post.mockResolvedValueOnce(wirePage(2, []));
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe(localOnly);
  expect(await store.view([first, live, ref(10)])).toEqual({
    token,
    after: 2,
    waiting: 0,
    values: [false, true, true],
  });
});

it.each([404, 409])(
  "keeps unproven HTTP %i assignments retryable",
  async (status) => {
    const { db, selected, store } = fixture;
    const token = await store.enable([first], guard);
    for (const body of [
      { error: "conflict", status },
      { ...obsolete, status, ...ref(1) },
      { ...obsolete, status, generation: 2 },
      { ...obsolete, status, epoch: "foreign" },
      { ...obsolete, status, extra: true },
      { ...obsolete, status: status === 404 ? 409 : 404 },
    ]) {
      service.post.mockResolvedValueOnce(Response.json(body, { status }));
      await expect(runFavoriteSync(db, selected, token)).rejects.toBeDefined();
      expect(await store.pending(token, 8)).toEqual([assignment]);
    }
  },
);

it("preserves a later tap and a historical entry while retiring a matching obsolete assignment", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  const receipt = crypto.randomUUID();
  service.post
    .mockImplementationOnce(async () => {
      await store.choose(token, first, false, guard, receipt);
      return Response.json(obsolete, { status: 404 });
    })
    .mockResolvedValueOnce(
      wirePage(0, [{ ...first, revision: 1, favorite: true }]),
    );
  await expect(runFavoriteSync(db, selected, token)).resolves.toBe(localOnly);
  expect(await store.viewWithIntents([first])).toMatchObject({
    receipts: [receipt],
    values: [false],
    waiting: 0,
    after: 1,
  });
  const fresh = { ...first, generation: 2 };
  await store.choose(token, fresh, true, guard);
  expect(await store.pending(token, 8)).toEqual([{ ...assignment, ...fresh }]);
});

it("rejects an obsolete response if the session changes before the storage transaction", async () => {
  const { db, selected, store } = fixture;
  const token = await store.enable([first], guard);
  service.post.mockImplementationOnce(() => {
    service.session.mockResolvedValueOnce(
      Response.json({ ...identity, device: "foreign" }),
    );
    return Promise.resolve(Response.json(obsolete, { status: 404 }));
  });
  await expect(runFavoriteSync(db, selected, token)).rejects.toBeDefined();
  expect(await store.pending(token, 8)).toEqual([assignment]);
  expect(service.post).toHaveBeenCalledOnce();
});
