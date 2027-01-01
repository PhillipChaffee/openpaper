import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./reading-position-controls-fixture";
import { getRoute, setRoute } from "./reading-position-transport-fixture";
import {
  guard,
  reply,
  requests,
  selector,
} from "./reading-position-sync-fixture";
import { article, bookmark, tracker } from "./reading-position-tracker-fixture";
import { positionJournal } from "./reading-position-journal";
import * as storage from "./storage";
import { viewport } from "./reading-position-fixture";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Interrupt the enrolled journal after staging a scalar and before its durable write.
 * @param offset - Earlier deliberate movement.
 * @returns Live enrolled account with only a recovery marker for this movement.
 */
async function interrupted(offset: number) {
  const ui = await setup(true, true);
  const { token } = await ui.store.view();
  if (!token) throw Error("Expected active enrollment");
  const journal = positionJournal(ui.selected.binding, ui.store);
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error("Interrupted"));
  await expect(
    journal.record({ token, ref: article, revision: 0, offset, guard }),
  ).rejects.toThrow("Interrupted");
  await journal.settled();
  expect(await ui.store.pending(token, 1)).toEqual([]);
  return ui;
}

it("never revives an interrupted movement matching only the inspected passage, then sends a real scroll", async () => {
  const ui = await interrupted(41);
  ui.values.set(bookmark, "20");
  ui.service.post.mockResolvedValueOnce(reply(article, 0, null));
  const reading = await tracker(ui, ui.controller, 41);
  await vi.waitFor(() => {
    expect(ui.service.posts()).toHaveLength(1);
  });
  expect(requests(ui.service)).toEqual([[getRoute, selector(article)]]);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  expect(ui.values.get(bookmark)).toBe("20");
  expect(reading.view.body.scrollTop).toBe(40);
  ui.service.post.mockResolvedValueOnce(reply(article, 1, 60));
  reading.view.scroll(60);
  expect(reading.view.onProgress).toHaveBeenCalledExactlyOnceWith(60);
  expect(reading.view.meter.value).toBe(60);
  ui.controller.sync();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  expect(requests(ui.service)).toEqual([
    [getRoute, selector(article)],
    [setRoute, { ...selector(article), expected_revision: 0, offset: 60 }],
  ]);
  reading.close();
  ui.stop();
  ui.db.close();
});

it("recovers a genuine interrupted movement at the saved bookmark while inspecting another passage", async () => {
  const ui = await interrupted(20);
  ui.values.set(bookmark, "20");
  ui.service.post.mockResolvedValueOnce(reply(article, 1, 20));
  const reading = await tracker(ui, ui.controller, 41);
  await vi.waitFor(() => {
    expect(ui.service.posts()).toHaveLength(1);
  });
  expect(requests(ui.service)).toEqual([
    [setRoute, { ...selector(article), expected_revision: 0, offset: 20 }],
  ]);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  expect(reading.prompt.hidden).toBe(false);
  expect(reading.view.body.scrollTop).toBe(40);
  reading.close();
  ui.stop();
  ui.db.close();
});

it("displays completion for a clamped passage without completing the library card", () => {
  const view = viewport("20");
  view.body.clampScroll = true;
  view.subscription.initial = 119;
  const close = view.bind(bookmark);
  expect(view.indicator.textContent).toBe("Reading progress: 100%");
  expect(view.meter.value).toBe(100);
  expect(view.onProgress).not.toHaveBeenCalled();
  view.scroll(100);
  view.body.clientWidth = 50;
  view.callbacks[0]?.();
  close();
  expect(view.onProgress).not.toHaveBeenCalled();
  expect(view.write).not.toHaveBeenCalled();
});

it("keeps an earlier queued movement when the user inspects a different passage offline", async () => {
  const ui = await setup(false, true);
  const { token } = await ui.store.view();
  if (!token) throw Error("Expected active enrollment");
  ui.values.set(bookmark, "20");
  await ui.store.move(token, article, 20, guard);
  const reading = await tracker(ui, ui.controller, 41);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/reconnect/iu);
  });
  expect(ui.service.posts()).toEqual([]);
  ui.service.post.mockResolvedValueOnce(reply(article, 1, 20));
  ui.connection.onLine = true;
  ui.events.dispatchEvent(new Event("online"));
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  expect(requests(ui.service)).toEqual([
    [setRoute, { ...selector(article), expected_revision: 0, offset: 20 }],
  ]);
  expect(reading.view.body.scrollTop).toBe(40);
  expect(ui.values.get(bookmark)).toBe("20");
  reading.close();
  ui.stop();
  ui.db.close();
});

it("requires an actual saved zero before recovering a marker at the first scalar", async () => {
  const ui = await interrupted(0);
  ui.service.post.mockResolvedValueOnce(reply(article, 0, null));
  const reading = await tracker(ui, ui.controller, 0);
  await vi.waitFor(() => {
    expect(ui.service.posts()).toHaveLength(1);
  });
  expect(requests(ui.service)).toEqual([[getRoute, selector(article)]]);
  reading.close();
  ui.stop();
  ui.db.close();
});

it("saves a genuine local scroll back to the passage before the debounce expires", () => {
  const view = viewport("20");
  view.subscription.initial = 40;
  const close = view.bind(bookmark);
  view.scroll(60);
  view.scroll(40);
  close();
  expect(view.write).toHaveBeenCalledExactlyOnceWith(bookmark, "40");
  expect(view.onProgress).toHaveBeenLastCalledWith(40);
});
