import { afterEach, expect, it, vi } from "vitest";
import {
  PositionOpening,
  preparePositionSnapshot,
} from "./reading-position-opening";
import { positionJournal } from "./reading-position-journal";
import { setup } from "./reading-position-controls-fixture";
import { guard, reference } from "./reading-position-sync-fixture";
import { ref, entry } from "./reading-position-transport-fixture";

/** Provide an exact enrolled store and independently observable opening.
 * @returns Durable authority and local reader callbacks without network.
 */
async function selected() {
  const ui = await setup(false, true);
  await vi.waitFor(() => {
    expect(ui.checkbox.checked).toBe(true);
  });
  ui.stop();
  const { token } = await ui.store.view();
  if (!token) throw Error("Missing enrollment");
  const journal = positionJournal(ui.selected.binding, ui.store);
  let current: string | null = token;
  const failed = vi.fn();
  const view = { store: ui.store, journal, token: () => current, failed };
  const offer = vi.fn();
  const opening = new PositionOpening(
    { ref, store: ui.store, journal, reader: { current: () => 0, offer } },
    {
      enrolled: (generation) => current === generation,
      changed: vi.fn(),
      moving: vi.fn(),
      failed,
    },
  );
  return {
    ...ui,
    token,
    journal,
    view,
    offer,
    opening,
    failed,
    select: (value: string | null) => {
      current = value;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("refuses a prepared checkpoint if consent changes before the local authority or fence is read", async () => {
  const ui = await selected();
  ui.select(crypto.randomUUID());
  expect(await preparePositionSnapshot(ref, ui.view)).toBeUndefined();
  ui.select(ui.token);
  const actual = ui.store.view;
  const reading = vi
    .spyOn(ui.store, "view")
    .mockImplementationOnce(async (article) => {
      const snapshot = await actual(article);
      ui.select(null);
      return snapshot;
    });
  expect(await preparePositionSnapshot(ref, ui.view)).toBeUndefined();
  ui.select(ui.token);
  const fence = ui.journal.prepare;
  vi.spyOn(ui.journal, "prepare").mockImplementationOnce(async (request) => {
    ui.select(null);
    return fence(request);
  });
  expect(await preparePositionSnapshot(ref, ui.view)).toBeUndefined();
  ui.select(ui.token);
  reading.mockRejectedValueOnce(Error("Storage unavailable"));
  expect(await preparePositionSnapshot(ref, ui.view)).toBeUndefined();
  expect(ui.failed).toHaveBeenCalledOnce();
  ui.db.close();
});

it("preserves an offer after unrelated work and supersedes it when the actual selected position changes", async () => {
  const ui = await selected();
  await ui.opening.activate(ui.token, 0);
  await ui.store.observe(ui.token, ref, { ...entry, offset: 2 }, guard);
  await ui.opening.refresh(ui.token, true);
  expect(ui.offer).toHaveBeenLastCalledWith(2);
  await ui.store.move(ui.token, reference(2), 1, guard);
  const count = ui.offer.mock.calls.length;
  await ui.opening.refresh(ui.token, false);
  expect(ui.offer).toHaveBeenCalledTimes(count);
  await ui.store.move(ui.token, ref, 1, guard);
  await ui.opening.refresh(ui.token, false);
  expect(ui.offer).toHaveBeenLastCalledWith(null);
  await ui.store.revoke(ui.token);
  await ui.opening.refresh(ui.token, true);
  expect(ui.offer).toHaveBeenLastCalledWith(null);
  ui.opening.close();
  await ui.opening.refresh(ui.token, true);
  ui.db.close();
});

it("fails a stale movement without recreating the earlier authority and retries a failed recovery", async () => {
  const ui = await selected();
  vi.spyOn(ui.journal, "recover").mockRejectedValueOnce(
    Error("Interrupted recovery"),
  );
  await expect(ui.opening.activate(ui.token, 0)).rejects.toThrow(
    "Interrupted recovery",
  );
  await ui.opening.activate(ui.token);
  await ui.store.observe(ui.token, ref, entry, guard);
  ui.opening.move(1);
  await ui.journal.settled();
  await vi.waitFor(() => {
    expect(ui.failed).toHaveBeenCalledTimes(2);
  });
  expect(await ui.store.view(ref)).toMatchObject({ offset: 0, waiting: 0 });
  ui.opening.close();
  expect(ui.opening.canCapture()).toBe(false);
  ui.db.close();
});

it("retains an unchanged verified offer and withdraws it when authority changes during its refresh", async () => {
  const ui = await selected();
  await ui.opening.activate(ui.token, 0);
  await ui.store.observe(ui.token, ref, { ...entry, offset: 2 }, guard);
  await ui.opening.refresh(ui.token, true);
  const count = ui.offer.mock.calls.length;
  await ui.opening.refresh(ui.token, true);
  expect(ui.offer).toHaveBeenCalledTimes(count);
  const pending = ui.store.pending;
  vi.spyOn(ui.store, "pending").mockImplementationOnce(async (...args) => {
    const result = await pending(...args);
    await ui.store.observe(
      ui.token,
      ref,
      { ...entry, revision: 2, offset: 1 },
      guard,
    );
    return result;
  });
  await ui.opening.refresh(ui.token, false);
  expect(ui.offer).toHaveBeenLastCalledWith(null);
  await ui.opening.refresh(ui.token, true);
  expect(ui.offer).toHaveBeenLastCalledWith(1);
  ui.db.close();
});

it("retires a connection closed while loading the local snapshot", async () => {
  const ui = await selected();
  const preparing = ui.opening.activate(ui.token);
  ui.opening.close();
  ui.opening.flush();
  await preparing;
  ui.opening.move(2);
  expect(ui.opening.canCapture()).toBe(false);
  expect(await ui.store.view(ref)).toMatchObject({ waiting: 0 });
  ui.db.close();
});
