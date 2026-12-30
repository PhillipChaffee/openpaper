import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./reading-position-controls-fixture";
import {
  guard,
  reference,
  reply,
  requests,
  selector,
} from "./reading-position-sync-fixture";
import { getRoute, ref, setRoute } from "./reading-position-transport-fixture";

const duringRequest = "during request";
const synced = /synced/iu;
const first = [setRoute, { ...selector(ref), expected_revision: 0, offset: 1 }];
const last = [setRoute, { ...selector(ref), expected_revision: 1, offset: 2 }];
const initial = [getRoute, selector(ref)];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Freeze the first assignment in IndexedDB before a second deliberate movement.
 * @returns Mounted article, enrollment token and request log under a controlled clock.
 */
async function burst() {
  const ui = await setup(true, true);
  ui.service.post.mockResolvedValueOnce(reply(ref, 0, null));
  const article = await ui.open(ui.controller);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(synced);
  });
  const { token } = await ui.store.view();
  if (!token) throw Error("Missing enrollment");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  article.move(1);
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ value: 1, waiting: 1 });
  });
  await vi.advanceTimersByTimeAsync(80);
  const second = async () => {
    article.move(2);
    await vi.waitFor(async () => {
      expect(await ui.store.view(ref)).toMatchObject({ value: 2, waiting: 1 });
    });
  };
  const delivered = async () => {
    await vi.waitFor(async () => {
      expect(await ui.store.view(ref)).toMatchObject({
        offset: 2,
        revision: 2,
        waiting: 0,
      });
    });
    expect(requests(ui.service)).toEqual([initial, first, last]);
  };
  return { ui, article, second, delivered, token };
}

it.each(["open", "closed", duringRequest])(
  "delivers the last movement without another trigger when %s",
  async (mode) => {
    const { ui, article, second, delivered } = await burst();
    ui.service.post
      .mockImplementationOnce(async () => {
        if (mode === duringRequest) await second();
        return reply(ref, 1, 1);
      })
      .mockResolvedValueOnce(reply(ref, 2, 2));
    if (mode !== duringRequest) await second();
    if (mode === "closed") article.stop();
    else await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => {
      expect(ui.service.posts().length).toBeGreaterThan(1);
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await delivered();
    ui.stop();
    ui.db.close();
  },
);

it("keeps a failed successor retryable without automatic retries", async () => {
  const { ui, second, token } = await burst();
  await second();
  ui.service.post
    .mockResolvedValueOnce(reply(ref, 1, 1))
    .mockRejectedValueOnce(Error("Lost acknowledgement"));
  await vi.advanceTimersByTimeAsync(3_000);
  await vi.waitFor(() => {
    expect(ui.service.post).toHaveBeenCalledTimes(3);
    expect(ui.status.value).toMatch(/pending/iu);
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests(ui.service)).toEqual([initial, first, last]);
  expect(await ui.store.pending(token, 4)).toEqual([
    { ...ref, expected_revision: 1, offset: 2 },
  ]);
  ui.service.post.mockResolvedValueOnce(reply(ref, 2, 2));
  ui.controller.sync();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(synced);
  });
  expect(requests(ui.service)).toEqual([initial, first, last, last]);
  ui.stop();
  ui.db.close();
});

it.each(["stop", "re-enroll"])(
  "retires a pending burst on %s",
  async (action) => {
    const { ui, second } = await burst();
    await second();
    if (action === "stop") ui.stop();
    else {
      ui.change(false);
      ui.service.post.mockResolvedValueOnce(reply(ref, 0, null));
      ui.change(true);
    }
    await vi.waitFor(() => {
      expect(ui.status.value).toMatch(action === "stop" ? /^$/u : synced);
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests(ui.service)).toEqual(
      action === "stop" ? [initial] : [initial, initial],
    );
    ui.stop();
    ui.db.close();
  },
);

it("counts promoted assignments against the four-write pass limit", async () => {
  const { ui, token, second } = await burst();
  await second();
  const others = [reference(2), reference(3), reference(4)];
  for (const row of others) await ui.store.move(token, row, 1, guard);
  ui.service.post
    .mockResolvedValueOnce(reply(ref, 1, 1))
    .mockResolvedValueOnce(reply(ref, 2, 2));
  for (const row of others)
    ui.service.post.mockResolvedValueOnce(reply(row, 1, 1));
  await vi.advanceTimersByTimeAsync(3_000);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/more reading positions pending/iu);
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests(ui.service)).toEqual([
    initial,
    first,
    last,
    ...others
      .slice(0, 2)
      .map((row) => [
        setRoute,
        { ...selector(row), expected_revision: 0, offset: 1 },
      ]),
  ]);
  expect(await ui.store.pending(token, 4)).toEqual([
    { ...reference(4), offset: 1, expected_revision: 0 },
  ]);
  ui.stop();
  ui.db.close();
});

it("delivers the final distinct coordinate at the sustained reading deadline", async () => {
  const { ui, article, delivered } = await burst();
  ui.service.post
    .mockResolvedValueOnce(reply(ref, 1, 1))
    .mockResolvedValueOnce(reply(ref, 2, 2));
  for (let step = 0; step < 7; ++step) {
    await vi.advanceTimersByTimeAsync(2_000);
    article.move(step % 2 === 0 ? 2 : 1);
  }
  expect(requests(ui.service)).toEqual([initial]);
  await vi.advanceTimersByTimeAsync(1_000);
  await delivered();
  ui.stop();
  ui.db.close();
});

it("prioritizes the just-closed article over an older failing save without another lookup", async () => {
  const ui = await setup(true, true);
  ui.service.post.mockResolvedValueOnce(reply(ref, 0, null));
  const article = await ui.open(ui.controller);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(synced);
  });
  const { token } = await ui.store.view();
  if (!token) throw Error("Missing enrollment");
  const older = reference(3);
  await ui.store.move(token, older, 1, guard);
  article.move(1);
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ value: 1 });
  });
  article.move(2);
  ui.service.post
    .mockResolvedValueOnce(reply(ref, 1, 1))
    .mockResolvedValueOnce(reply(ref, 2, 2))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  article.stop();
  await vi.waitFor(() => {
    expect(ui.service.post).toHaveBeenCalledTimes(4);
    expect(ui.status.value).toMatch(/pending/iu);
  });
  expect(requests(ui.service)).toEqual([
    initial,
    first,
    last,
    [setRoute, { ...selector(older), expected_revision: 0, offset: 1 }],
  ]);
  expect(await ui.store.view(ref)).toMatchObject({ offset: 2, waiting: 1 });
  ui.stop();
  ui.db.close();
});
