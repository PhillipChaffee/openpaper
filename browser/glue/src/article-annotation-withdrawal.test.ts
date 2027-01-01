import { it, expect, vi } from "vitest";
import {
  api,
  delayed,
  fullBrowser,
  holdCommit,
  pause,
  paused,
  resume,
  synced,
  unavailable,
} from "./article-annotation-connection-fixture";
import * as storage from "./storage";

/** Leave a stale reader on A, resume as B, and stall a third reader in B delivery.
 * @returns Three independent openings sharing only one writable notification slot.
 */
async function overlapping() {
  const { f, a: stale, slot } = await fullBrowser("ordinary");
  const old = await api().read();
  if (!old.token) throw Error();
  await api().consent(old.generation, { op: "pause", token: old.token });
  const current = f.mount();
  await current.see(paused);
  current.click(resume);
  await current.see(synced);
  const stalled = delayed();
  const sibling = f.mount({ deliver: stalled.deliver });
  await vi.waitUntil(() => stalled.deliver.mock.calls.length);
  const pass = stalled.pass();
  if (!pass.checkpoint.token || pass.checkpoint.token === old.token)
    throw Error();
  return { f, slot, stale, current, stalled, sibling, pass };
}

it.each([true, false])(
  "keeps B fenced across overlapping pauses with stale A first %s",
  async (staleFirst) => {
    const { f, slot, stale, current, stalled, sibling, pass } =
      await overlapping();
    const hold = holdCommit();
    const { check, signal } = pass.session;
    try {
      if (staleFirst) stale.click(pause);
      expect(check).not.toThrow();
      current.click(pause);
      expect(check).toThrow();
      if (!staleFirst) stale.click(pause);
      expect(check).toThrow();
      const signalValue = f.values.get(slot);
      await hold.entered();
      await stale.see(pause);
      expect((await api().read()).token).toBe(pass.checkpoint.token);
      expect(f.values.get(slot)).toBe(signalValue);
      expect(check).toThrow();
      sibling.storage(slot);
      expect(signal.aborted).toBe(true);
      await sibling.see("unavailable");
    } finally {
      hold.release();
      stalled.finish();
    }
    await current.see(paused);
    current.click(resume);
    await current.see(synced);
    expect((await api().read()).token).not.toBe(pass.checkpoint.token);
    expect(stalled.deliver).toHaveBeenCalledOnce();
  },
);

it("recovers only the latest withdrawal after both clicks and a failed durable write", async () => {
  const { f, slot, stale, current, stalled, sibling, pass } =
    await overlapping();
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error("Full"));
  stale.click(pause);
  current.click(pause);
  await current.see(unavailable);
  await stale.see(pause);
  expect(pass.session.check).toThrow();
  sibling.storage(slot);
  expect(pass.session.signal.aborted).toBe(true);
  stalled.finish();
  current.stop();
  sibling.stop();
  stale.stop();
  const reopened = f.mount();
  await reopened.see(paused);
  expect(reopened.deliver.mock.calls.length).toBe(0);
  reopened.click(resume);
  await reopened.see(synced);
  expect((await api().read()).token).not.toBe(pass.checkpoint.token);
});

it("keeps a fresh resume live while cleanup from a stale pause finishes", async () => {
  const { f, slot, stale, current, stalled, sibling, pass } =
    await overlapping();
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = storage.readCheckpoint;
  vi.spyOn(storage, "readCheckpoint").mockImplementationOnce(
    async (...args) => {
      await pending;
      return read(...args);
    },
  );
  stale.click(pause);
  expect(pass.session.check).not.toThrow();
  current.click(pause);
  expect(pass.session.check).toThrow();
  await current.see(paused);
  sibling.stop();
  stalled.finish();
  const resumed = delayed();
  const fresh = f.mount({ deliver: resumed.deliver });
  await fresh.see(paused);
  fresh.click(resume);
  await vi.waitUntil(() => resumed.deliver.mock.calls.length);
  release();
  await stale.see(pause);
  fresh.storage(slot);
  const next = resumed.pass();
  expect(next.checkpoint.token).not.toBe(pass.checkpoint.token);
  expect(next.session.check).not.toThrow();
  resumed.finish();
  await fresh.see(synced);
  expect(resumed.deliver).toHaveBeenCalledOnce();
});

it("keeps Pause available without uploading when a fallback signal is unreadable", async () => {
  const { f, a, slot } = await fullBrowser("ordinary");
  f.values.set(slot, "p:malformed");
  const sibling = f.mount();
  await sibling.see("unavailable");
  expect(sibling.deliver.mock.calls.length).toBe(0);
  a.click(pause);
  await a.see(paused);
  expect((await api().read()).token).toBeNull();
});

it("allows delivery of a newer durable enrollment before its notification arrives", async () => {
  const { f, a, slot } = await fullBrowser("enrollment");
  const old = await api().read();
  if (!old.token) throw Error();
  const disabled = await api().consent(old.generation, {
    op: "pause",
    token: old.token,
  });
  const token = crypto.randomUUID();
  await api().consent(disabled.generation, { op: "enable", token });
  const stalled = delayed();
  const b = f.mount({ deliver: stalled.deliver });
  await vi.waitUntil(() => stalled.deliver.mock.calls.length);
  const pass = stalled.pass();
  expect(pass.checkpoint.token).toBe(token);
  a.click(pause);
  await a.see(pause);
  b.storage(slot);
  expect(pass.session.check).not.toThrow();
  stalled.finish();
  await b.see(synced);
});
