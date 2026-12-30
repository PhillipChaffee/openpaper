import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./reading-position-controls-fixture";
import { ref, getRoute } from "./reading-position-transport-fixture";
import { reply, requests } from "./reading-position-sync-fixture";
import { viewport } from "./reading-position-fixture";
import { Control } from "./paced-reading-fixture";
import { positionPrompt, type PositionReader } from "./reading-position-prompt";
import { confirmedScope } from "./confirmed";
import * as storage from "./storage";

const article = { ...ref, length: 120 };
const bookmark = "synthetic-reading-bookmark";

/** Connect the actual scalar tracker and prompt to the selected position controller.
 * @param ui - Real durable preference store and selected browser account.
 * @param controller - Existing or reopened library selection.
 * @returns Visible prompt, tracked geometry and local bookmark operations.
 */
async function tracker(
  ui: Awaited<ReturnType<typeof setup>>,
  controller: PositionReader,
) {
  const connect: PositionReader["connect"] = controller.prepare
    ? await controller.prepare(article)
    : (actual, reader) => controller.connect(actual, reader);
  const storage = localStorage;
  const view = viewport(null);
  Object.assign(ui.events, { matchMedia: view.window.matchMedia });
  vi.stubGlobal("window", ui.events);
  vi.stubGlobal("localStorage", storage);
  Object.assign(document, { createElement: (tag: string) => new Control(tag) });
  const host = new Control("div");
  view.subscription.connect = positionPrompt(
    host as unknown as HTMLElement,
    article,
    { connect },
  );
  const close = view.bind(bookmark);
  const [prompt] = host.children;
  const [resume, stay] = host.find("button");
  if (!prompt || !resume || !stay) throw Error("Missing actual prompt");
  return { view, close, prompt, resume, stay };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("does not upload a real scroll captured before the consent debounce expires", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  const reading = await tracker(ui, ui.controller);
  ui.service.post.mockResolvedValueOnce(reply(article, 0, null));
  reading.view.scroll(40);
  ui.change(true);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  await vi.waitFor(() => {
    expect(ui.values.get(bookmark)).toBe("40");
  });
  reading.close();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  expect(requests(ui.service).map(([path]) => path)).toEqual([getRoute]);
  ui.stop();
  ui.db.close();
});

it("offers an existing different bookmark after real local-only reading and does not echo resume", async () => {
  const ui = await setup();
  await vi.waitFor(() => {
    expect(ui.checkbox.disabled).toBe(false);
  });
  const reading = await tracker(ui, ui.controller);
  reading.view.scroll(40);
  await vi.waitFor(() => {
    expect(ui.values.get(bookmark)).toBe("40");
  });
  ui.service.post.mockResolvedValueOnce(reply(article, 1, 20));
  ui.change(true);
  await vi.waitFor(() => {
    expect(reading.prompt.hidden).toBe(false);
  });
  reading.resume.onclick?.();
  expect(ui.values.get(bookmark)).toBe("20");
  expect(requests(ui.service).map(([path]) => path)).toEqual([getRoute]);
  reading.close();
  ui.stop();
  ui.db.close();
});

it("preserves a real sibling prompt after another tab verifies the same authority and retracts it on revocation", async () => {
  const ui = await setup(true, true);
  ui.service.post.mockResolvedValueOnce(reply(article, 1, 20));
  const first = await tracker(ui, ui.controller);
  await vi.waitFor(() => {
    expect(first.prompt.hidden).toBe(false);
  });
  const sibling = ui.mount();
  ui.service.post.mockResolvedValueOnce(reply(article, 1, 20));
  const second = await tracker(ui, sibling.controller);
  await vi.waitFor(() => {
    expect(second.prompt.hidden).toBe(false);
  });
  const key =
    "openpaper:reading-positions:1:" +
    JSON.stringify(confirmedScope(ui.selected.binding));
  ui.events.dispatchEvent(Object.assign(new Event("storage"), { key }));
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  expect(first.prompt.hidden).toBe(false);
  expect(second.prompt.hidden).toBe(false);
  first.stay.onclick?.();
  expect(first.prompt.hidden).toBe(true);
  expect(second.prompt.hidden).toBe(false);
  sibling.change(false);
  ui.events.dispatchEvent(
    Object.assign(new Event("storage"), { key: key + ":enrollment" }),
  );
  await vi.waitFor(() => {
    expect(second.prompt.hidden).toBe(true);
  });
  expect(requests(ui.service).map(([path]) => path)).toEqual([
    getRoute,
    getRoute,
  ]);
  first.close();
  second.close();
  ui.stop();
  sibling.stop();
  ui.db.close();
});

it("stages the first enrolled scroll immediately and recovers it after an interrupted write and reload", async () => {
  const ui = await setup(false, true);
  const first = await tracker(ui, ui.controller);
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockRejectedValueOnce(Error("Interrupted movement"));
  first.view.scroll(40);
  expect(ui.values.get(bookmark)).toBe("40");
  expect(
    [...ui.values.keys()].some((key) =>
      key.startsWith("openpaper:reading-position-movement:"),
    ),
  ).toBe(true);
  await vi.waitFor(() => {
    expect(writes).toHaveBeenCalled();
  });
  ui.stop();
  first.close();
  const reopened = ui.mount(false);
  const second = await tracker(ui, reopened.controller);
  await vi.waitFor(async () => {
    expect(await ui.store.view(article)).toMatchObject({
      value: 40,
      waiting: 1,
    });
  });
  expect(second.view.body.scrollTop).toBe(40);
  expect(ui.service.fetcher).not.toHaveBeenCalled();
  second.close();
  reopened.stop();
  ui.db.close();
});

it("flushes delayed scrolls under the previous grant on sibling opt-in and rapid off-on", async () => {
  const ui = await setup(false);
  const first = await tracker(ui, ui.controller);
  const peer = ui.mount(false);
  await vi.waitFor(() => {
    expect(peer.checkbox.disabled).toBe(false);
  });
  first.view.scroll(30);
  peer.change(true);
  await vi.waitFor(() => {
    expect(peer.status.value).toMatch(/paused offline/iu);
  });
  const key =
    "openpaper:reading-positions:1:" +
    JSON.stringify(confirmedScope(ui.selected.binding)) +
    ":enrollment";
  ui.events.dispatchEvent(Object.assign(new Event("storage"), { key }));
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/paused offline/iu);
  });
  expect(ui.values.get(bookmark)).toBe("30");
  expect(await ui.store.view(article)).toMatchObject({ waiting: 0 });
  first.view.scroll(40);
  await vi.waitFor(async () => {
    expect(await ui.store.view(article)).toMatchObject({
      value: 40,
      waiting: 1,
    });
  });
  ui.change(false);
  first.view.scroll(60);
  ui.change(true);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/paused offline/iu);
  });
  expect(ui.values.get(bookmark)).toBe("60");
  expect(await ui.store.view(article)).toMatchObject({
    value: null,
    waiting: 0,
  });
  first.view.scroll(70);
  await vi.waitFor(async () => {
    expect(await ui.store.view(article)).toMatchObject({
      value: 70,
      waiting: 1,
    });
  });
  expect(ui.service.fetcher).not.toHaveBeenCalled();
  first.close();
  ui.stop();
  peer.stop();
  ui.db.close();
});

it("keeps a movement private after sibling retirement even before the storage event is processed", async () => {
  const ui = await setup(false, true);
  const first = await tracker(ui, ui.controller);
  const peer = ui.mount(false);
  await vi.waitFor(() => {
    expect(peer.checkbox.checked).toBe(true);
  });
  peer.change(false);
  await vi.waitFor(async () => {
    expect(await ui.store.view()).toMatchObject({ token: null });
  });
  first.view.scroll(40);
  await vi.waitFor(() => {
    expect(ui.values.get(bookmark)).toBe("40");
  });
  expect(
    [...ui.values.keys()].some((key) =>
      key.startsWith("openpaper:reading-position-movement:"),
    ),
  ).toBe(false);
  expect(ui.service.fetcher).not.toHaveBeenCalled();
  first.close();
  ui.stop();
  peer.stop();
  ui.db.close();
});

it("honors an intervening visible scroll when accepting an offered position", async () => {
  const ui = await setup(true, true);
  ui.service.post.mockResolvedValueOnce(reply(article, 1, 20));
  const reading = await tracker(ui, ui.controller);
  await vi.waitFor(() => {
    expect(reading.prompt.hidden).toBe(false);
  });
  reading.view.body.scrollTop = 40;
  reading.resume.onclick?.();
  expect(reading.prompt.hidden).toBe(true);
  expect(ui.values.get(bookmark)).toBe("40");
  expect(reading.view.body.scrollTop).toBe(40);
  await vi.waitFor(async () => {
    expect(await ui.store.view(article)).toMatchObject({
      value: 40,
      waiting: 1,
    });
  });
  ui.stop();
  reading.close();
  ui.db.close();
});
