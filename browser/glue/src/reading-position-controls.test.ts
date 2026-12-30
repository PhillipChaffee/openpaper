import { afterEach, expect, it, vi } from "vitest";
import {
  openPositionSync,
  guard,
  reply,
  requests,
  selector,
} from "./reading-position-sync-fixture";
import { ref, getRoute, setRoute } from "./reading-position-transport-fixture";
import {
  mountReadingPositions,
  stopReadingPositions,
} from "./reading-position-controls";
import { sessionKey } from "./session";

/** Mount a real store and synthetic browser session with an observable preference UI.
 * @param verified - Whether the mount follows live session verification.
 * @param enrolled - Whether the store already has explicit consent.
 * @returns Reopenable controls and transport request log.
 */
async function setup(verified = true, enrolled = false) {
  const fixture = await openPositionSync();
  const { db, selected, store, service } = fixture;
  if (enrolled) await store.enable(guard);
  const values = new Map([
    [
      sessionKey,
      JSON.stringify({ device: service.live.device, csrf: service.live.grant }),
    ],
  ]);
  const events = new EventTarget();
  const connection = { onLine: verified };
  vi.stubGlobal("window", events);
  vi.stubGlobal("navigator", connection);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const mount = (live = verified) => {
    const checkbox = {
      disabled: true,
      checked: false,
      isConnected: true,
      onchange: null as null | (() => void),
    };
    const status = { value: "" };
    const controls = {
      checkbox: checkbox as unknown as HTMLInputElement,
      status: status as HTMLOutputElement,
    };
    const controller = mountReadingPositions(db, controls, {
      ...selected,
      current: () => true,
      verified: live,
    });
    const change = (wanted: boolean) => {
      checkbox.checked = wanted;
      checkbox.onchange?.();
    };
    const stop = () => {
      stopReadingPositions(controls.checkbox, controls.status);
    };
    return { controller, checkbox, status, change, stop };
  };
  return { ...fixture, ...mount(), mount, open, events, connection, values };
}

/** Connect an exact article and simulate deliberate scalar movement.
 * @param controller - Selected library's position controls.
 * @param offset - Device-local position at the time of opening.
 * @returns Observable remote offers and movement actions.
 */
function open(
  controller: ReturnType<typeof mountReadingPositions>,
  offset = 0,
) {
  const offer = vi.fn();
  let anchor = offset;
  const subscription = controller.connect(ref, {
    current: () => anchor,
    offer,
  });
  return {
    offer,
    move: (value: number) => {
      anchor = value;
      subscription.move(value);
    },
    stop: subscription.stop,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps history local, looks up a deliberate opt-in, offers zero and uses the observed revision for a new choice", async () => {
  const ui = await setup();
  const article = ui.open(ui.controller, 2);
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
  const article = ui.open(ui.controller);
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
