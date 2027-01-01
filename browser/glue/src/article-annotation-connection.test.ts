import { expect, it, vi } from "vitest";
import {
  api,
  browser,
  delayed,
  done,
  enable,
  enrolled,
  fullBrowser,
  identity,
  off,
  pause,
  paused,
  recipient,
  resume,
  sync,
  synced,
  unavailable,
} from "./article-annotation-connection-fixture";
import type {
  AnnotationDelivery,
  AnnotationOutcome,
} from "./article-annotation-delivery-types";
import {
  add,
  db,
  edit,
  ref,
  row,
  scope,
  store,
  text,
} from "./article-highlight-store-fixture";
import { SessionRejected, sessionKey } from "./session";
import * as storage from "./storage";

const token = crypto.randomUUID();
const online = "online";
const keep = "Keep this browser’s version";
const review = "Review changes";
const conflict = {
  key: "exact",
  local: "first",
  remote: "second",
  quote: "repeat",
};
const compare = (request: AnnotationDelivery) =>
  Promise.resolve({ ...done(request), conflicts: [conflict] });

it("keeps disclosure, wakes and unenrolled edits local, then reopens only this enabled article", async () => {
  const f = browser();
  const a = f.mount();
  await a.see(off);
  a.start();
  a.storage(null);
  await store.change(add);
  a.changed();
  await a.see(off);
  expect((await api().read()).journal).toBe("");
  expect(a.deliver).not.toHaveBeenCalled();
  const button = a.panel.button(enable);
  button.click();
  button.click();
  await a.see(synced);
  const saved = await api().read();
  expect(saved.token).toBeTruthy();
  expect(a.deliver).toHaveBeenCalledOnce();
  expect(a.deliver.mock.calls[0]?.[0].checkpoint).toEqual(saved);
  expect(a.refresh).not.toHaveBeenCalled();
  a.stop();
  const next = f.mount();
  await next.see(synced);
  expect(next.deliver).toHaveBeenCalledOnce();
  const other = f.mount({ ref: { ...ref, generation: 2 } });
  await other.see(off);
  expect(other.deliver).not.toHaveBeenCalled();
  expect(JSON.stringify([...f.values])).not.toContain(text);
  expect(JSON.stringify([...f.values])).not.toContain("literal");
});

it("keeps paused intent and rotates consent only on an explicit resume", async () => {
  const f = await enrolled(token);
  const a = f.mount();
  await a.see(synced);
  a.click(pause);
  await a.see(paused);
  await store.change(add);
  a.changed();
  a.events.dispatchEvent(new Event(online));
  await a.see(paused);
  const pending = await api().read();
  expect(pending.token).toBeNull();
  expect(pending.journal).not.toBe("");
  expect(a.deliver).toHaveBeenCalledOnce();
  a.stop();
  const b = f.mount();
  await b.see(paused);
  b.click(resume);
  await b.see(synced);
  const saved = await api().read();
  expect(saved.token).not.toBe(token);
  expect(saved.image).toBe(pending.image);
  expect(b.deliver.mock.calls[0]?.[0].checkpoint).toEqual(saved);
});

it("refuses to replay an enable click after its displayed checkpoint changed", async () => {
  const a = browser().mount();
  await a.see(off);
  await store.change(add);
  a.click(enable);
  await a.see(off);
  expect(a.refresh).toHaveBeenCalledOnce();
  expect(a.deliver).not.toHaveBeenCalled();
  expect((await api().read()).token).toBeNull();
});

it("stays local across offline enrollment and a cached opening until reconnect", async () => {
  const f = browser();
  f.network.onLine = false;
  const a = f.mount();
  await a.see(off);
  a.click(enable);
  await a.see("offline");
  expect(a.panel.button(sync).disabled).toBe(true);
  expect(a.deliver).not.toHaveBeenCalled();
  a.stop();
  f.network.onLine = true;
  const b = f.mount({ verified: false });
  await b.see(pause);
  await store.change(add);
  b.changed();
  await vi.waitUntil(() => !b.panel.button(sync).disabled);
  expect(b.deliver).not.toHaveBeenCalled();
  b.events.dispatchEvent(new Event(online));
  await b.see(synced);
  expect(b.deliver).toHaveBeenCalledOnce();
  f.network.onLine = false;
  b.events.dispatchEvent(new Event("offline"));
  await b.see("offline");
  b.click(pause);
  await b.see(paused);
  expect(b.deliver).toHaveBeenCalledOnce();
});

it("sanitizes opaque failures and handles only one deliberate retry", async () => {
  const f = await enrolled(token);
  const deliver = vi
    .fn((request: AnnotationDelivery) => Promise.resolve(done(request)))
    .mockRejectedValueOnce(Error(text));
  const a = f.mount({ deliver, verified: false });
  await a.see(pause);
  a.click(sync);
  await a.see("interrupted");
  expect(a.panel.text).not.toContain(text);
  expect(deliver).toHaveBeenCalledOnce();
  const button = a.panel.button(sync);
  button.click();
  button.click();
  await a.see(synced);
  expect(deliver).toHaveBeenCalledTimes(2);
});

it("blocks a rejected session through reconnect and edits but permits pause", async () => {
  const f = await enrolled(token);
  const deliver = vi.fn(() => Promise.reject(new SessionRejected()));
  const a = f.mount({ deliver });
  await a.see("Sign in");
  await store.change(add);
  a.changed();
  a.events.dispatchEvent(new Event(online));
  await a.see("Sign in");
  expect(deliver).toHaveBeenCalledOnce();
  a.click(pause);
  await a.see(paused);
});

it("dispatches the exact displayed conflict once and checks its generation again", async () => {
  const f = await enrolled(token);
  const deliver =
    vi.fn<(request: AnnotationDelivery) => Promise<AnnotationOutcome>>(compare);
  const a = f.mount({ deliver });
  await a.see(review);
  const old = a.panel.button(keep);
  old.click();
  old.click();
  await a.see(review);
  expect(deliver.mock.calls[1]?.[0].decision).toEqual({
    op: "resolve",
    key: conflict.key,
    choice: "local",
  });
  await store.change(add);
  a.click(keep);
  await a.see("versions have changed");
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(a.panel.text).not.toContain(conflict.remote);
  expect(a.refresh).toHaveBeenCalledOnce();
});

it("invalidates review immediately on a sibling edit and never answers a notification with a send", async () => {
  const f = await enrolled(token);
  const deliver = vi.fn(compare);
  const a = f.mount({ deliver });
  await a.see(review);
  const old = a.panel.button(keep);
  await store.change(add);
  a.storage(null);
  old.click();
  await vi.waitUntil(() => a.refresh.mock.calls.length);
  expect(a.panel.text).not.toContain(conflict.remote);
  expect(deliver).toHaveBeenCalledOnce();
});

it("merges quick edits and reconnect into one trailing pass after the old driver settles", async () => {
  const f = await enrolled(token);
  const stalled = delayed();
  const deliver = vi
    .fn((request: AnnotationDelivery) => Promise.resolve(done(request)))
    .mockImplementationOnce(stalled.deliver);
  const a = f.mount({ deliver });
  await vi.waitUntil(() => deliver.mock.calls.length);
  await store.change(add);
  a.changed();
  await store.change(edit);
  a.changed();
  a.events.dispatchEvent(new Event(online));
  expect(stalled.pass().session.signal.aborted).toBe(true);
  expect(deliver).toHaveBeenCalledOnce();
  stalled.pass().committed(stalled.pass().checkpoint, true);
  stalled.finish();
  await a.see(synced);
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(deliver.mock.calls[1]?.[0].checkpoint).toEqual(await api().read());
  expect(a.refresh).not.toHaveBeenCalled();
});

it("hides actions on damaged journal metadata while leaving local reads intact", async () => {
  await store.change(add);
  await storage.commitRows(db, scope, {
    expected: 1,
    rows: [["journal", "broken"]],
  });
  const a = browser().mount();
  await a.see(unavailable);
  expect(a.panel.all("button")).toHaveLength(0);
  expect(a.deliver).not.toHaveBeenCalled();
  expect(await store.read()).toEqual([row]);
});

it("fails closed on mismatched identities, missing grants and blocked storage", () => {
  const f = browser();
  const changed = f.mount({ identity: { ...identity, device: "other" } });
  expect(changed.panel.text).toContain(unavailable);
  f.values.delete(sessionKey);
  const missing = f.mount();
  expect(missing.panel.text).toContain(unavailable);
  vi.spyOn(f.memory, "getItem").mockImplementation(() => {
    throw Error(text);
  });
  const blocked = f.mount();
  blocked.changed();
  expect(blocked.panel.text).toContain(unavailable);
  expect(blocked.panel.text).not.toContain(text);
  blocked.stop();
  expect(blocked.panel.text).toBe("");
});

it("repaints a sibling edit discovered in the local save read before its delayed notification", async () => {
  const f = await enrolled(token);
  const a = f.mount();
  await a.see(synced);
  await store.change(add);
  const read = storage.readCheckpoint;
  vi.spyOn(storage, "readCheckpoint").mockImplementationOnce(
    async (...args) => {
      await store.change(edit);
      return read(...args);
    },
  );
  a.changed();
  await a.see(synced);
  a.storage(recipient(f.values, "article-annotations:"));
  await a.see(synced);
  expect(a.refresh).toHaveBeenCalledOnce();
  expect(a.deliver).toHaveBeenCalledTimes(2);
  expect(a.deliver.mock.calls[1]?.[0].checkpoint).toEqual(await api().read());
});

it.each(["marker", "ordinary"])(
  "keeps an exact pause through ordinary wakes and a failed durable write under %s restrictions",
  async (quota) => {
    const { f, a, limit } = await fullBrowser(quota);
    const saved = await api().read();
    vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error("Full"));
    a.click(pause);
    await a.see(unavailable);
    await store.change(quota === "ordinary" ? edit : add);
    a.changed();
    await a.see(pause);
    a.stop();
    const b = f.mount();
    await b.see(paused);
    expect(b.deliver.mock.calls.length).toBe(0);
    expect((await api().read()).token).toBeNull();
    limit.mockRestore();
    b.click(resume);
    await b.see(synced);
    expect((await api().read()).token).not.toBe(saved.token);
  },
);
