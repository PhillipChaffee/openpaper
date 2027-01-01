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
  binding,
  db,
  guard,
  ref,
  text,
} from "./article-highlight-store-fixture";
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
