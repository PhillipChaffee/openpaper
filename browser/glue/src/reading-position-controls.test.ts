import { afterEach, expect, it, vi } from "vitest";
import { reply, requests, selector } from "./reading-position-sync-fixture";
import { ref, getRoute, setRoute } from "./reading-position-transport-fixture";
import { setup } from "./reading-position-controls-fixture";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps history local, looks up a deliberate opt-in, offers zero and uses the observed revision for a new choice", async () => {
  const ui = await setup();
  const article = await ui.open(ui.controller, 2);
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  article.move(1);
  expect(ui.service.fetcher).not.toHaveBeenCalled();
  ui.service.post.mockResolvedValueOnce(reply(ref, 1, 0));
  ui.change(true);
  await vi.waitFor(() => {
    expect(article.offer).toHaveBeenCalledWith(0);
  });
  expect(requests(ui.service)).toEqual([[getRoute, selector(ref)]]);
  ui.service.post.mockResolvedValueOnce(reply(ref, 2, 2));
  article.move(2);
  article.stop();
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({
      revision: 2,
      offset: 2,
      waiting: 0,
    });
  });
  expect(requests(ui.service)).toEqual([
    [getRoute, selector(ref)],
    [setRoute, { ...selector(ref), expected_revision: 1, offset: 2 }],
  ]);
  ui.stop();
  ui.db.close();
});

it("journals while a verified request is delayed and never offers a remote offset after local movement", async () => {
  const ui = await setup(true, true);
  let respond: (value: Response) => void = () => {};
  ui.service.post.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        respond = resolve;
      }),
  );
  const article = await ui.open(ui.controller);
  await vi.waitFor(() => {
    expect(ui.service.post).toHaveBeenCalledOnce();
  });
  article.move(2);
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ value: 2, waiting: 1 });
  });
  respond(reply(ref, 1, 1));
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ revision: 1 });
  });
  expect(article.offer).not.toHaveBeenCalledWith(1);
  ui.service.post.mockResolvedValueOnce(reply(ref, 1, 1));
  article.stop();
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ waiting: 0 });
  });
  ui.stop();
  ui.db.close();
});
