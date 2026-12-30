import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./reading-position-controls-fixture";
import {
  guard,
  reply,
  requests,
  selector,
} from "./reading-position-sync-fixture";
import { ref, getRoute, setRoute } from "./reading-position-transport-fixture";
import { confirmedScope } from "./confirmed";
import { sessionKey } from "./session";
import * as storage from "./storage";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("queues cached choices without network and verifies the live session when reopening the library", async () => {
  const ui = await setup(false, true);
  const article = await ui.open(ui.controller);
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  article.move(2);
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ value: 2, waiting: 1 });
  });
  expect(ui.service.fetcher).not.toHaveBeenCalled();
  ui.stop();
  ui.connection.onLine = true;
  const reopened = ui.mount(true);
  ui.service.post.mockResolvedValueOnce(reply(ref, 1, 2));
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ revision: 1, waiting: 0 });
  });
  expect(requests(ui.service)).toEqual([
    [setRoute, { ...selector(ref), expected_revision: 0, offset: 2 }],
  ]);
  expect(ui.service.fetcher.mock.calls[0]?.[0]).toBe("/v1/session");
  reopened.stop();
  ui.db.close();
});

it("recovers an exact interrupted movement before the reopened article observes new authority", async () => {
  const ui = await setup(false, true);
  const article = await ui.open(ui.controller);
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/paused offline/iu);
  });
  article.move(1);
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ value: 1 });
  });
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockRejectedValueOnce(Error("Interrupted"));
  article.move(2);
  expect(
    [...ui.values.keys()].some((key) =>
      key.startsWith("openpaper:reading-position-movement:"),
    ),
  ).toBe(true);
  await vi.waitFor(() => {
    expect(writes).toHaveBeenCalled();
  });
  ui.stop();
  const reopened = ui.mount(false);
  await ui.open(reopened.controller, 2);
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ value: 2 });
  });
  expect(ui.service.fetcher).not.toHaveBeenCalled();
  ui.service.post
    .mockResolvedValueOnce(reply(ref, 1, 1))
    .mockResolvedValueOnce(reply(ref, 2, 2));
  ui.connection.onLine = true;
  ui.events.dispatchEvent(new Event("online"));
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ revision: 1, value: 2 });
  });
  reopened.controller.sync();
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ revision: 2, waiting: 0 });
  });
  expect(requests(ui.service).map(([path]) => path)).toEqual([
    setRoute,
    setRoute,
  ]);
  reopened.stop();
  ui.db.close();
});

it("retires the exact enrollment for sibling views and immediate reload before a stale request returns", async () => {
  const ui = await setup(true, true);
  const { token } = await ui.store.view();
  if (!token) throw Error("Missing test enrollment");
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
  const sibling = ui.mount();
  await vi.waitFor(() => {
    expect(sibling.checkbox.checked).toBe(true);
  });
  sibling.change(false);
  const key =
    "openpaper:reading-positions:1:" +
    JSON.stringify(confirmedScope(ui.selected.binding)) +
    ":enrollment";
  ui.events.dispatchEvent(Object.assign(new Event("storage"), { key }));
  ui.stop();
  sibling.stop();
  const reloaded = ui.mount();
  respond(reply(ref, 1, 2));
  await vi.waitFor(async () => {
    expect(await ui.store.view()).toMatchObject({ token: null });
  });
  await vi.waitFor(() => {
    expect(reloaded.checkbox.disabled).toBe(false);
  });
  expect(reloaded.checkbox.checked).toBe(false);
  expect(article.offer).not.toHaveBeenCalledWith(2);
  const replacement = await ui.store.enable(guard);
  expect(replacement).not.toBe(token);
  expect(ui.service.posts()).toHaveLength(1);
  reloaded.stop();
  ui.db.close();
});

it("ignores a delayed reply when the grant or library selection changes", async () => {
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
  ui.values.set(sessionKey, "null");
  ui.unselect();
  respond(reply(ref, 1, 2));
  article.move(1);
  ui.controller.sync();
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ revision: 0, waiting: 0 });
  });
  expect(requests(ui.service)).toEqual([[getRoute, selector(ref)]]);
  expect(article.offer).not.toHaveBeenCalledWith(2);
  ui.stop();
  ui.db.close();
});

it("keeps unproven early choices private and immediately journals the next prepared opening's movement", async () => {
  const ui = await setup(false, true);
  const first = ui.controller.connect(ref, {
    current: () => 1,
    offer: vi.fn(),
  });
  first.move(1);
  first.stop();
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  expect(await ui.store.view(ref)).toMatchObject({ value: null, waiting: 0 });
  const second = await ui.open(ui.controller, 1);
  second.move(2);
  first.move(0);
  first.stop();
  second.stop();
  await vi.waitFor(async () => {
    expect(await ui.store.view(ref)).toMatchObject({ value: 2, waiting: 1 });
  });
  expect(ui.service.fetcher).not.toHaveBeenCalled();
  ui.stop();
  ui.db.close();
});

it("keeps consent failure visible and retires a failed opt-out before a fresh opt-in", async () => {
  const ui = await setup(false);
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  const writes = vi.spyOn(storage, "commitRows");
  writes.mockRejectedValueOnce(Error("Could not save enrollment"));
  ui.change(true);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/unavailable/iu);
  });
  expect(ui.checkbox.checked).toBe(false);
  ui.change(true);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/paused offline/iu);
  });
  const { token } = await ui.store.view();
  vi.spyOn(ui.db, "transaction").mockImplementationOnce(() => {
    throw Error("Could not retire");
  });
  ui.change(false);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/could not save this change/iu);
  });
  expect(ui.checkbox.checked).toBe(false);
  ui.change(true);
  await vi.waitFor(async () => {
    const view = await ui.store.view();
    expect(view.token).not.toBe(token);
    expect(view.token).not.toBeNull();
  });
  expect(ui.service.fetcher).not.toHaveBeenCalled();
  ui.stop();
  ui.db.close();
});

it("reports a local offline queue read failure without inventing pending movements", async () => {
  const ui = await setup(false, true);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/paused offline/iu);
  });
  vi.spyOn(storage, "readCheckpoint").mockRejectedValueOnce(
    Error("Unavailable local queue"),
  );
  ui.controller.sync();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/unavailable/iu);
  });
  expect(ui.service.fetcher).not.toHaveBeenCalled();
  ui.stop();
  ui.db.close();
});
