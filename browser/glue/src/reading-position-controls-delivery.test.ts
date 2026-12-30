import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./reading-position-controls-fixture";
import { reply, requests, selector } from "./reading-position-sync-fixture";
import { ref, getRoute, setRoute } from "./reading-position-transport-fixture";
import { capability } from "./favorites-transport-fixture";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("uses each own confirmed revision for the next deliberate movement in the same opening", async () => {
  const ui = await setup(true, true);
  ui.service.post.mockResolvedValueOnce(reply(ref, 0, null));
  const article = await ui.open(ui.controller);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  ui.service.post.mockResolvedValueOnce(reply(ref, 1, 1));
  article.move(1);
  ui.controller.sync();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  ui.service.post.mockResolvedValueOnce(reply(ref, 2, 2));
  article.move(2);
  ui.controller.sync();
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({
      revision: 2,
      offset: 2,
      waiting: 0,
    });
  });
  expect(requests(ui.service)).toEqual([
    [getRoute, selector(ref)],
    [setRoute, { ...selector(ref), expected_revision: 0, offset: 1 }],
    [setRoute, { ...selector(ref), expected_revision: 1, offset: 2 }],
  ]);
  ui.stop();
  ui.db.close();
});

it("bounds a continuous movement burst, and coalesces later explicit triggers after failure", async () => {
  const ui = await setup(true, true);
  ui.service.post.mockResolvedValueOnce(reply(ref, 0, null));
  const article = await ui.open(ui.controller);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  ui.service.post.mockRejectedValueOnce(Error("Unavailable"));
  for (let movement = 0; movement < 7; ++movement) {
    const offset = (movement % 2) + 1;
    article.move(offset);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ui.service.posts()).toHaveLength(1);
  }
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => {
    expect(ui.service.posts()).toHaveLength(2);
  });
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/pending/iu);
  });
  ui.service.post.mockResolvedValueOnce(reply(ref, 1, 1));
  ui.controller.sync();
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ waiting: 0, offset: 1 });
  });
  expect(requests(ui.service)).toEqual([
    [getRoute, selector(ref)],
    [setRoute, { ...selector(ref), expected_revision: 0, offset: 1 }],
    [setRoute, { ...selector(ref), expected_revision: 0, offset: 1 }],
  ]);
  ui.stop();
  ui.db.close();
});

it("reports unsupported service, rejected live session and a later authority conflict without unwanted offers", async () => {
  const ui = await setup(true, true);
  ui.service.capability.mockResolvedValueOnce(Response.json(capability));
  const article = await ui.open(ui.controller, 2);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/does not support/iu);
  });
  expect(ui.service.post).not.toHaveBeenCalled();
  ui.service.session.mockResolvedValueOnce(new Response(null, { status: 401 }));
  ui.controller.sync();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/sign in again/iu);
  });
  expect(ui.service.post).not.toHaveBeenCalled();
  ui.service.post.mockResolvedValueOnce(reply(ref, 1, 0));
  article.move(1);
  ui.controller.sync();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/newer server/iu);
  });
  expect(article.offer).not.toHaveBeenCalledWith(0);
  expect(requests(ui.service)).toEqual([
    [setRoute, { ...selector(ref), expected_revision: 0, offset: 1 }],
  ]);
  ui.stop();
  ui.db.close();
});
