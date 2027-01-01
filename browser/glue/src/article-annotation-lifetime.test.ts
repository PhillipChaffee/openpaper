import { expect, it, vi } from "vitest";
import {
  api,
  browser,
  delayed,
  done,
  enable,
  fullBrowser,
  holdCommit,
  limitStorage,
  off,
  pause,
  recipient,
  resume,
  paused,
  sync,
  synced,
  unavailable,
} from "./article-annotation-connection-fixture";
import type { AnnotationDelivery } from "./article-annotation-delivery-types";
import { AnnotationCheckpointChanged } from "./article-annotation-store";
import {
  add,
  edit,
  ref,
  row,
  store,
  text,
} from "./article-highlight-store-fixture";
import { sessionKey } from "./session";
import * as storage from "./storage";

const token = crypto.randomUUID();
const enroll = () => api().consent(0, { op: "enable", token });
const online = "online";
const notification = "article-annotations:";
const enrollment = ":enrollment";
const revoke = "-revoke:";

it("withdraws immediately and finishes exact retirement after a close and an interleaved edit", async () => {
  const before = await enroll();
  const stalled = delayed();
  const f = browser();
  const a = f.mount({ deliver: stalled.deliver });
  await vi.waitUntil(() => stalled.deliver.mock.calls.length);
  const commit = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockImplementationOnce(async (...args) => {
      await store.change(add);
      return commit(...args);
    });
  a.click(pause);
  const { session, committed, store: guarded } = stalled.pass();
  expect(session.signal.aborted).toBe(true);
  expect(session.check).toThrow();
  expect(recipient(f.values, revoke)).toContain(token);
  a.stop();
  committed(before, true);
  stalled.finish();
  await expect(guarded.read()).rejects.toBeDefined();
  await vi.waitUntil(async () => (await api().read()).token === null);
  expect(writes).toHaveBeenCalledTimes(3);
  expect(await store.read()).toEqual([row]);
  expect(a.refresh).not.toHaveBeenCalled();
  expect(a.panel.text).toBe("");
});

it.each([false, true])(
  "never retires an intervening enrollment with a stale pause button under quota %s",
  async (full) => {
    await enroll();
    const f = browser();
    const a = f.mount();
    await a.see(synced);
    await api().consent(1, { op: "pause", token });
    const stalled = delayed();
    const b = f.mount({ deliver: stalled.deliver });
    await b.see(paused);
    b.click(resume);
    await vi.waitUntil(() => stalled.deliver.mock.calls.length);
    const pass = stalled.pass();
    const next = pass.checkpoint.token;
    if (!next || next === token) throw Error("Missing replacement");
    if (full) limitStorage(f, true);
    a.click(pause);
    expect(pass.session.check).not.toThrow();
    await a.see(pause);
    b.storage(recipient(f.values, notification));
    await pass.store.check(3, next);
    expect(pass.session.signal.aborted).toBe(false);
    stalled.finish();
    await b.see(synced);
    expect(stalled.deliver).toHaveBeenCalledOnce();
    expect((await api().read()).token).toBe(next);
    expect(a.deliver).toHaveBeenCalledOnce();
  },
);

it("repairs a failed retirement before any network on reopen and isolates the marker by article", async () => {
  await enroll();
  const other = { ...ref, generation: 2 };
  await api(other).consent(0, { op: "enable", token });
  const f = browser();
  const a = f.mount();
  await a.see(synced);
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error(text));
  a.click(pause);
  await a.see(unavailable);
  expect(a.panel.text).not.toContain(text);
  const marker = recipient(f.values, revoke);
  expect(f.values.get(marker)).toBe("off");
  expect((await api().read()).token).toBe(token);
  a.stop();
  const b = f.mount({ ref: other });
  await b.see(synced);
  expect((await api(other).read()).token).toBe(token);
  const c = f.mount();
  await c.see(paused);
  expect(c.deliver).not.toHaveBeenCalled();
  expect(f.values.has(marker)).toBe(false);
});

it("withdraws durably when local storage writes are blocked", async () => {
  await enroll();
  const f = browser();
  const a = f.mount();
  await a.see(synced);
  vi.spyOn(f.memory, "setItem").mockImplementation(() => {
    throw Error(text);
  });
  a.click(pause);
  await a.see(paused);
  expect((await api().read()).token).toBeNull();
  expect(a.deliver).toHaveBeenCalledOnce();
});

it.each([revoke, enrollment])(
  "checks %s key readability before delivery while keeping Pause available",
  async (blocked) => {
    await enroll();
    const f = browser();
    const get = f.memory.getItem;
    vi.spyOn(f.memory, "getItem").mockImplementation((key) => {
      if (key.includes(blocked)) throw Error(text);
      return get(key);
    });
    const a = f.mount();
    await a.see(pause);
    expect(a.panel.text).toContain("unavailable");
    expect(a.panel.button(sync).disabled).toBe(true);
    expect(a.deliver).not.toHaveBeenCalled();
    a.click(pause);
    await a.see(paused);
    expect((await api().read()).token).toBeNull();
  },
);

it("a sibling can stop work before a pending retirement has reached IndexedDB", async () => {
  await enroll();
  const f = browser();
  const stalled = delayed();
  const a = f.mount({ deliver: stalled.deliver });
  const b = f.mount();
  await b.see(synced);
  const { session } = stalled.pass();
  b.click(pause);
  expect(session.check).toThrow();
  a.storage(recipient(f.values, notification));
  expect(session.signal.aborted).toBe(true);
  await b.see(paused);
  a.storage(recipient(f.values, enrollment));
  await a.see(paused);
  stalled.finish();
  expect(stalled.deliver).toHaveBeenCalledOnce();
});

it("repairs the displayed local image after a sibling write without echoing it", async () => {
  await enroll();
  const f = browser();
  const a = f.mount({ verified: false });
  const b = f.mount();
  await b.see(synced);
  await store.change(add);
  b.changed();
  await b.see(synced);
  const key = recipient(f.values, notification);
  a.storage(key);
  await vi.waitUntil(() => a.refresh.mock.calls.length);
  const value = f.values.get(key);
  a.storage(key);
  await vi.waitUntil(() => !a.panel.button(sync).disabled);
  expect(a.refresh).toHaveBeenCalledOnce();
  expect(a.deliver).not.toHaveBeenCalled();
  expect(f.values.get(key)).toBe(value);
});

it("does not interrupt a pass for unrelated notifications or an unchanged checkpoint", async () => {
  await enroll();
  const f = browser();
  const stalled = delayed();
  const a = f.mount({ deliver: stalled.deliver });
  await vi.waitUntil(() => stalled.deliver.mock.calls.length);
  const b = f.mount({ ref: { ...ref, generation: 2 } });
  await b.see(off);
  b.click(enable);
  await b.see(synced);
  a.storage(recipient(f.values, enrollment));
  a.storage(null);
  await api().read();
  expect(stalled.pass().session.signal.aborted).toBe(false);
  stalled.finish();
  await a.see(synced);
  expect(a.refresh).not.toHaveBeenCalled();
  expect(stalled.deliver).toHaveBeenCalledOnce();
});

it("refreshes exactly once per applied pull and protects the checked store from late callbacks", async () => {
  await enroll();
  const deliver = vi.fn(async (pass: AnnotationDelivery) => {
    await store.change(add);
    const saved = await pass.store.read();
    pass.committed(saved, true);
    return { ...done(pass), checkpoint: saved };
  });
  const a = browser().mount({ deliver });
  await a.see(synced);
  const pass = deliver.mock.calls[0]?.[0];
  if (!pass) throw Error();
  pass.committed(pass.checkpoint, true);
  await expect(pass.store.read()).rejects.toBeDefined();
  expect(a.refresh).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledOnce();
});

it.each(["selection", "grant", "panel", "stop", "body"])(
  "disarms a stalled driver after losing its %s",
  async (reason) => {
    await enroll();
    const f = browser();
    const stalled = delayed();
    const reference = { ...ref };
    const a = f.mount({ deliver: stalled.deliver, ref: reference });
    await vi.waitUntil(() => stalled.deliver.mock.calls.length);
    const pass = stalled.pass();
    const button = a.panel.button(pause);
    if (reason === "selection") a.current.mockReturnValue(false);
    if (reason === "grant") {
      f.values.set(sessionKey, "replacement");
      a.storage(sessionKey);
    }
    if (reason === "panel") a.root.replaceChildren();
    if (reason === "stop") a.stop();
    if (reason === "body") reference.generation++;
    expect(pass.session.check).toThrow();
    expect(pass.session.signal.aborted).toBe(true);
    pass.committed(pass.checkpoint, true);
    stalled.finish();
    a.changed();
    a.events.dispatchEvent(new Event(online));
    button.click();
    expect((await api().read()).token).toBe(token);
    expect(a.refresh).not.toHaveBeenCalled();
    expect(a.panel.text).toBe("");
  },
);

it("reconciles a lost CAS without retrying a network operation behind the reader", async () => {
  await enroll();
  const deliver = vi.fn(async () => {
    await store.change(add);
    throw new AnnotationCheckpointChanged();
  });
  const a = browser().mount({ deliver });
  await vi.waitUntil(() => a.refresh.mock.calls.length);
  expect(deliver).toHaveBeenCalledOnce();
  await store.change(edit);
  expect((await store.read())[0]?.note).toBe(edit.note);
});

it.each(["marker", "enrollment", "ordinary"])(
  "fences the withdrawn pass before a stalled commit under %s quota restrictions",
  async (quota) => {
    const { f, a, slot } = await fullBrowser(quota);
    const saved = await api().read();
    const before = f.values.get(slot);
    const stalled = delayed();
    const b = f.mount({ deliver: stalled.deliver });
    await vi.waitUntil(() => stalled.deliver.mock.calls.length);
    const hold = holdCommit();
    a.click(pause);
    await hold.entered();
    const { session } = stalled.pass();
    try {
      expect((await api().read()).token).toBe(saved.token);
      expect(f.values.get(slot)).not.toBe(before);
      expect(f.values.get(slot)?.length).toBe(before?.length);
      expect(session.check).toThrow();
      b.storage(slot);
      expect(session.signal.aborted).toBe(true);
      await b.see("unavailable");
      expect(b.panel.button(sync).disabled).toBe(true);
    } finally {
      hold.release();
      stalled.finish();
    }
    await a.see(paused);
    expect(stalled.deliver).toHaveBeenCalledOnce();
  },
);
