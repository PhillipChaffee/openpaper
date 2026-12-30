import { vi } from "vitest";
import { openPositionSync, guard } from "./reading-position-sync-fixture";
import { ref } from "./reading-position-transport-fixture";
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
export async function setup(verified = true, enrolled = false) {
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
    let active = true;
    const controller = mountReadingPositions(db, controls, {
      ...selected,
      current: () => active,
      verified: live,
    });
    const change = (wanted: boolean) => {
      checkbox.checked = wanted;
      checkbox.onchange?.();
    };
    const stop = () => {
      active = false;
      stopReadingPositions(controls.checkbox, controls.status);
    };
    return {
      controller,
      checkbox,
      status,
      change,
      stop,
      unselect: () => {
        active = false;
      },
    };
  };
  return { ...fixture, ...mount(), mount, open, events, connection, values };
}

/** Connect an exact article and simulate deliberate scalar movement.
 * @param controller - Selected library's position controls.
 * @param offset - Device-local position at the time of opening.
 * @returns Observable remote offers and movement actions.
 */
async function open(
  controller: ReturnType<typeof mountReadingPositions>,
  offset = 0,
) {
  const offer = vi.fn();
  let anchor = offset;
  const connect = await controller.prepare(ref);
  const subscription = connect(ref, {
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
