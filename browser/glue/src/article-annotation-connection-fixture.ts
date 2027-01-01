import { afterEach, vi } from "vitest";
import { articleAnnotationConnection } from "./article-annotation-connection";
import { Element } from "./article-annotation-controls-fixture";
import type {
  AnnotationDelivery,
  AnnotationOutcome,
} from "./article-annotation-delivery-types";
import type { AnnotationOpening } from "./article-annotation-lifetime";
import { articleAnnotationStore } from "./article-annotation-store";
import {
  add,
  binding,
  db,
  store,
  guard,
  ref,
  text,
} from "./article-highlight-store-fixture";
import * as storage from "./storage";
import { sessionKey } from "./session";

export const pause = "Pause note sync";
export const enable = "Enable note sync";
export const resume = "Resume note sync";
export const sync = "Sync now";
export const synced = "Notes are up to date";
export const paused = "Note sync · Paused";
export const off = "Note sync · Off";
export const unavailable = "Note sync · Unavailable";
export const identity = {
  ...binding.remote,
  device: binding.device,
  epoch: binding.epoch,
};
/** Inspect durable consent through the real Wasm gate.
 * @param reference - Article revision under test.
 * @returns Independent enrollment observer.
 */
export const api = (reference = ref) =>
  articleAnnotationStore(db, binding, reference, text, guard);
/** Simulate successful delivery without changing the local pair.
 * @param options - Checked driver input.
 * @param options.checkpoint - Snapshot underlying the result.
 * @returns Up-to-date status for this exact generation.
 */
export const done = ({
  checkpoint,
}: AnnotationDelivery): AnnotationOutcome => ({
  checkpoint,
  status: "synced",
  conflicts: [],
});

/** Delay one network pass independently of its signal to exercise late replies.
 * @returns Deferred result and a controllable driver.
 */
export function delayed() {
  let finish!: (value: AnnotationOutcome) => void;
  const result = new Promise<AnnotationOutcome>((resolve) => {
    finish = resolve;
  });
  const deliver = vi.fn<
    (pass: AnnotationDelivery) => Promise<AnnotationOutcome>
  >(() => result);
  const pass = () => {
    const call = deliver.mock.calls[0];
    if (!call) throw Error("No delivery");
    return call[0];
  };
  return {
    deliver,
    pass,
    finish: () => {
      finish(done(pass()));
    },
  };
}

/** Simulate storage events between windows that share the same replica database.
 * @returns Local settings and a mount function for independent openings.
 */
export function browser() {
  const values = new Map([
    [sessionKey, JSON.stringify({ device: identity.device, csrf: "fixture" })],
  ]);
  const memory = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  const network = { onLine: true };
  vi.stubGlobal("localStorage", memory);
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("document", {
    createElement: (tag: string) => new Element(tag),
  });
  return { mount, network, values, memory };
}

const retire: (() => void)[] = [];
const mount = (options: Partial<AnnotationOpening> = {}) => {
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  const root = new Element("root");
  const refresh = vi.fn();
  const current = vi.fn(() => true);
  const deliver = vi.fn((request: AnnotationDelivery) =>
    Promise.resolve(done(request)),
  );
  const reader = articleAnnotationConnection({
    db,
    binding,
    identity,
    verified: true,
    ref,
    text,
    current,
    refresh,
    deliver,
    ...options,
  });
  const panel = reader.panel as unknown as Element;
  retire.push(reader.stop);
  root.append(panel);
  reader.start();
  panel.open = true;
  const storage = (key: string | null) =>
    events.dispatchEvent(Object.assign(new Event("storage"), { key }));
  const see = (value: string) =>
    vi.waitUntil(
      () =>
        panel.text.includes(value) &&
        !panel.text.includes("Checking note sync"),
      { interval: 1 },
    );
  const click = (value: string) => {
    panel.button(value).click();
  };
  return {
    ...reader,
    panel,
    events,
    storage,
    refresh,
    current,
    root,
    deliver,
    see,
    click,
  };
};
afterEach(() => {
  for (const stop of retire.splice(0)) stop();
  vi.unstubAllGlobals();
});

/** Use an explicit reader action to obtain both the permit and Wasm consent.
 * @param token - Optional UUID for tests isolating identical tokens across articles.
 * @returns Shared browser and verified initial checkpoint.
 */
export async function enrolled(token = crypto.randomUUID()) {
  const f = browser();
  const a = f.mount();
  await a.see(off);
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(token);
  a.click(enable);
  await a.see(synced);
  a.stop();
  return { ...f, before: await api().read() };
}

/** Refuse marker allocation and optionally allow only same-sized replacement writes.
 * @param f - Browser with the selected article mounted.
 * @param sameSize - Require an existing value of the same size.
 * @returns Restriction that can be lifted before a fresh opt-in.
 */
export function limitStorage(f: ReturnType<typeof browser>, sameSize = false) {
  const write = f.memory.setItem;
  return vi.spyOn(f.memory, "setItem").mockImplementation((key, value) => {
    if (
      key.includes("-revoke:") ||
      (sameSize && f.values.get(key)?.length !== value.length)
    )
      throw Error("Full");
    return write(key, value);
  });
}

/** Enable an article with a notification slot that can be reused when storage fills up.
 * @param quota - Deny marker writes or allow only one notification slot.
 * @returns Selected browser, reader and writable key.
 */
export async function fullBrowser(quota: string) {
  const f = browser();
  const a = f.mount();
  await a.see(off);
  const ordinary = quota === "ordinary";
  if (ordinary) {
    await store.change(add);
    a.changed();
    await a.see(off);
  }
  a.click(enable);
  await a.see(synced);
  const keys = [...f.values.keys()].filter((key) =>
    key.includes("article-annotations:"),
  );
  const slot = keys.find((key) => key.endsWith(":enrollment") !== ordinary);
  if (!slot) throw Error("Missing notification");
  for (const key of keys) if (key !== slot) f.values.delete(key);
  const limit = limitStorage(f, quota !== "marker");
  return { f, a, slot, limit };
}

/** Stall an exact withdrawal write with the prior checkpoint still readable.
 * @returns Entry and release signals for one IndexedDB commit.
 */
export function holdCommit() {
  const commit = storage.commitRows;
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockImplementationOnce(async (...args) => {
      await hold;
      return commit(...args);
    });
  return {
    release,
    entered: () => vi.waitUntil(() => writes.mock.calls.length),
  };
}

/** Find the opaque notification slot for a simulated sibling event.
 * @param values - Synthetic shared storage.
 * @param suffix - Feature or signal discriminator.
 * @returns Matching event key.
 */
export const recipient = (values: Map<string, string>, suffix: string) => {
  const key = [...values.keys()].find((key) => key.includes(suffix));
  if (!key) throw Error("No matching notification");
  return key;
};
