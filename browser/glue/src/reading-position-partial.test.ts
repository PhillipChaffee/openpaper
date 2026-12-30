import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./reading-position-controls-fixture";
import {
  guard,
  reference,
  reply,
  requests,
} from "./reading-position-sync-fixture";
import {
  assignment,
  entry,
  getRoute,
  ref,
  setRoute,
} from "./reading-position-transport-fixture";

import { positionPrompt } from "./reading-position-prompt";
import { Control } from "./paced-reading-fixture";

const active = reference(2);
const detail = "private service error detail";
const pending = /pending/iu;
const lookupFailed = /could not check/iu;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Seed two distinct generations for one opted-in library and offer the newer text.
 * @param confirming - Whether an earlier device-local assignment is waiting for acknowledgement.
 * @returns Mounted controls, service and durable pending queue.
 */
async function openWithStaleSave(confirming = false) {
  const ui = await setup(true, true);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(/synced/iu);
  });
  const { token } = await ui.store.view();
  if (!token) throw Error("Missing enrollment");
  await ui.store.move(token, ref, 0, guard);
  if (confirming) await ui.store.move(token, active, 2, guard);
  const connect = await ui.controller.prepare(active);
  const host = new Control("div");
  vi.stubGlobal("document", {
    createElement: (tag: string) => new Control(tag),
  });
  const bind = positionPrompt(host as unknown as HTMLElement, active, {
    connect,
  });
  const resume = vi.fn(() => true);
  const open = () => {
    bind({ length: active.length, current: () => 2, resume });
    const [prompt] = host.children;
    const [button] = host.find("button");
    if (!prompt || !button) throw Error("Missing inline prompt");
    return { prompt, button, resume };
  };
  return { ui, token, open };
}

it.each([false, true])(
  "offers verified authority despite an unrelated stale assignment, confirming %s",
  async (confirming) => {
    const { ui, token, open } = await openWithStaleSave(confirming);
    ui.service.post
      .mockResolvedValueOnce(reply(active, 1, 0))
      .mockResolvedValueOnce(
        new Response(detail, { status: confirming ? 404 : 409 }),
      );
    const { prompt, button, resume } = open();
    await vi.waitFor(() => {
      expect(ui.status.value).toMatch(pending);
    });
    expect(prompt.hidden).toBe(false);
    button.onclick?.();
    expect(resume).toHaveBeenCalledExactlyOnceWith(0);
    expect(ui.status.value).not.toContain(detail);
    expect(requests(ui.service).map(([route]) => route)).toEqual([
      confirming ? setRoute : getRoute,
      setRoute,
    ]);
    expect(await ui.store.pending(token, 4)).toEqual([assignment]);
    ui.stop();
    ui.db.close();
  },
);

it.each([401, 403])(
  "withholds a verified offer if the session is rejected with HTTP %i during another assignment",
  async (status) => {
    const { ui, open, token } = await openWithStaleSave();
    ui.service.post
      .mockResolvedValueOnce(reply(active, 1, 0))
      .mockResolvedValueOnce(new Response(detail, { status }));
    const { prompt } = open();
    await vi.waitFor(() => {
      expect(ui.status.value).toMatch(/sign in again/iu);
    });
    expect(prompt.hidden).toBe(true);
    expect(ui.status.value).not.toContain(detail);
    expect(await ui.store.pending(token, 4)).toEqual([assignment]);
    ui.stop();
    ui.db.close();
  },
);

it("does not offer cached authority after a failed lookup even with another assignment pending", async () => {
  const { ui, open, token } = await openWithStaleSave();
  await ui.store.observe(
    token,
    active,
    { ...entry, generation: active.generation },
    guard,
  );
  ui.service.post.mockRejectedValueOnce(Error(detail));
  const { prompt } = open();
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(pending);
  });
  expect(prompt.hidden).toBe(true);
  expect(ui.status.value).not.toContain(detail);
  ui.stop();
  ui.db.close();
});

it("reports a failed lookup without claiming that a position is pending", async () => {
  const ui = await setup(true, true);
  ui.service.post.mockRejectedValueOnce(Error(detail));
  await ui.open(ui.controller);
  await vi.waitFor(() => {
    expect(ui.service.post).toHaveBeenCalledOnce();
    expect(ui.status.value).not.toMatch(/syncing/iu);
  });
  expect(ui.status.value).toMatch(lookupFailed);
  expect(ui.status.value).not.toMatch(pending);
  expect(ui.status.value).not.toContain(detail);
  expect(await ui.store.view()).toMatchObject({ waiting: 0 });
  ui.stop();
  ui.db.close();
});

it("withholds the earlier observation if the selected replica changes during another write", async () => {
  const { ui, open } = await openWithStaleSave();
  ui.service.post
    .mockResolvedValueOnce(reply(active, 1, 0))
    .mockImplementationOnce(() => {
      ui.selected.binding.incarnation = "changed";
      return Promise.resolve(new Response(null, { status: 409 }));
    });
  const { prompt } = open();
  await vi.waitFor(() => {
    expect(ui.service.post).toHaveBeenCalledTimes(2);
    expect(ui.status.value).not.toMatch(/syncing/iu);
  });
  expect(prompt.hidden).toBe(true);
  ui.stop();
  ui.db.close();
});
