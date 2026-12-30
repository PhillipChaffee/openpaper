import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { binding } from "./favorites-transport-fixture";
import { ref } from "./reading-position-transport-fixture";
import { readingPositionStore } from "./reading-position-store";
import { favoriteStore } from "./favorite-store";
import { confirmedScope } from "./confirmed";
import { replicaConsent } from "./replica-consent";
import { replicaEvents } from "./replica-events";
import { replicaRevocations } from "./replica-revocations";
import { openStore } from "./storage";

const guard = () => {};
const active = "reading-positions";
let db: IDBDatabase;
let store: ReturnType<typeof readingPositionStore>;
let values: Map<string, string>;
let events: EventTarget;
const callbacks = () => ({
  online: vi.fn(),
  offline: vi.fn(),
  changed: vi.fn(),
  enrollmentChanged: vi.fn(),
});
const announce = (key: string | null) =>
  events.dispatchEvent(Object.assign(new Event("storage"), { key }));

/** Delay one adoption callback without mocking durable data.
 * @returns A promise controlled by the test.
 */
function hold() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: release };
}

beforeEach(async () => {
  db = await openStore("replica-consent-" + crypto.randomUUID(), guard);
  store = readingPositionStore(db, binding);
  values = new Map();
  events = new EventTarget();
  vi.stubGlobal("window", events);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("retires the sibling token even when a pending opt-in is reversed and the view has closed before selection arrives", async () => {
  const sibling = await store.enable(guard);
  await store.move(sibling, ref, 1, guard);
  const notify = vi.fn();
  const revocations = replicaRevocations(binding, active, {
    revoke: store.revoke,
    notify,
  });
  let reached = false;
  let mounted = true;
  let proposal = "";
  const held = hold();
  const view = {
    current: () => mounted,
    begin: vi.fn(),
    failed: vi.fn(),
    complete: vi.fn(() => Promise.resolve()),
  };
  const consent = replicaConsent(
    async ({ token, current, selected }) => {
      proposal = token;
      const actual = await store.enable(() => {
        if (!current()) throw Error("Changed consent");
      }, token);
      reached = true;
      await held.promise;
      selected(actual);
    },
    revocations.retire,
    view,
  );
  consent.change(true, null);
  await vi.waitFor(() => {
    expect(reached).toBe(true);
  });
  expect(consent.pending()).toBe(true);
  consent.change(false, null);
  expect(consent.intent()).toBe(2);
  expect(revocations.marked(proposal)).toBe(true);
  mounted = false;
  expect((await store.view()).token).toBe(sibling);
  held.resolve();
  await consent.settled();
  expect(await store.view(ref)).toMatchObject({ token: null, waiting: 0 });
  expect(consent.pending()).toBe(false);
  expect(view.complete).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledTimes(4);
});

it("keeps exact pending enrollment through readback and honors a newer choice", async () => {
  const selected = vi.fn();
  const revocations = replicaRevocations(binding, active, {
    revoke: store.revoke,
    notify: vi.fn(),
  });
  const readback = hold();
  const view = {
    current: () => true,
    begin: vi.fn(),
    failed: vi.fn(),
    complete: vi.fn(async (wanted: boolean) => {
      if (wanted && selected.mock.calls.length === 1) await readback.promise;
    }),
  };
  const consent = replicaConsent(
    async ({ token, current, selected: capture }) => {
      await store.enable(
        () => {
          if (!current()) throw Error("Changed consent");
        },
        token,
        (actual) => {
          selected(actual);
          capture(actual);
        },
      );
    },
    revocations.retire,
    view,
  );
  consent.change(true, null);
  await vi.waitFor(() => {
    expect(view.complete).toHaveBeenCalledOnce();
  });
  const old = (await store.view()).token;
  consent.change(false, null);
  await vi.waitFor(async () => {
    expect((await store.view()).token).toBeNull();
  });
  consent.change(true, null);
  readback.resolve();
  await consent.settled();
  const renewal = (await store.view()).token;
  expect(renewal).not.toBeNull();
  expect(renewal).not.toBe(old);
  consent.adopted();
  consent.change(false, renewal);
  await consent.settled();
  expect((await store.view()).token).toBeNull();
});

it("scopes sibling notifications to the exact replica and feature and unsubscribes on closure", () => {
  const first = callbacks();
  const stars = callbacks();
  const positionEvents = replicaEvents(binding, active, first);
  const favoriteEvents = replicaEvents(binding, "favorites", stars);
  const lifetime = new AbortController();
  positionEvents.start(lifetime.signal);
  favoriteEvents.start(lifetime.signal);
  positionEvents.notify();
  favoriteEvents.notify(true);
  const scope = JSON.stringify(confirmedScope(binding));
  const positionKey = "openpaper:reading-positions:1:" + scope;
  expect(values.has(positionKey)).toBe(true);
  expect(values.has("openpaper:favorites:1:" + scope + ":enrollment")).toBe(
    true,
  );
  announce("other");
  announce(positionKey);
  expect(first.changed).toHaveBeenCalledOnce();
  expect(stars.changed).not.toHaveBeenCalled();
  announce(positionKey + ":enrollment");
  expect(first.enrollmentChanged).toHaveBeenCalledOnce();
  expect(stars.enrollmentChanged).not.toHaveBeenCalled();
  announce(null);
  expect(first.enrollmentChanged).toHaveBeenCalledTimes(2);
  expect(stars.enrollmentChanged).toHaveBeenCalledOnce();
  events.dispatchEvent(new Event("online"));
  events.dispatchEvent(new Event("offline"));
  expect(first.online).toHaveBeenCalledOnce();
  expect(stars.offline).toHaveBeenCalledOnce();
  lifetime.abort();
  announce(null);
  expect(first.enrollmentChanged).toHaveBeenCalledTimes(2);
});

it("deduplicates exact retirements and keeps markers independent across features and replicas", async () => {
  const token = await store.enable(guard);
  const stars = favoriteStore(db, binding);
  await stars.enable([], guard, token);
  const notify = vi.fn();
  const position = replicaRevocations(binding, active, {
    revoke: store.revoke,
    notify,
  });
  const favorite = replicaRevocations(binding, "favorites", {
    revoke: stars.revoke,
    notify,
  });
  const sibling = replicaRevocations(binding, active, {
    revoke: store.revoke,
    notify,
  });
  const device = replicaRevocations(
    { ...binding, device: crypto.randomUUID() },
    active,
    { revoke: store.revoke, notify },
  );
  const retirement = position.retire(token);
  expect(position.retire(token)).toBe(retirement);
  expect(position.marked(token)).toBe(true);
  expect(sibling.marked(token)).toBe(true);
  expect(favorite.marked(token)).toBe(false);
  expect(device.marked(token)).toBe(false);
  expect(position.marked(crypto.randomUUID())).toBe(false);
  await retirement;
  expect(position.marked(token)).toBe(false);
  expect(sibling.marked(token)).toBe(false);
  expect((await stars.view([])).token).toBe(token);
});

it("still retires durably when all synchronous storage operations are denied", async () => {
  const token = await store.enable(guard);
  const deny = () => {
    throw Error("Storage denied");
  };
  vi.spyOn(localStorage, "getItem").mockImplementation(deny);
  vi.spyOn(localStorage, "setItem").mockImplementation(deny);
  vi.spyOn(localStorage, "removeItem").mockImplementation(deny);
  const events = replicaEvents(binding, active, callbacks());
  const revocations = replicaRevocations(binding, active, {
    revoke: store.revoke,
    notify: () => {
      events.notify(true);
    },
  });
  expect(revocations.marked(token)).toBeUndefined();
  const retiring = revocations.retire(token);
  expect(revocations.marked(token)).toBe(true);
  await retiring;
  expect(revocations.marked(token)).toBeUndefined();
  expect((await store.view()).token).toBeNull();
});
