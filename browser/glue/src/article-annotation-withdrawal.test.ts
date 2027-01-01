import { it, expect, vi } from "vitest";
import {
  api,
  browser,
  delayed,
  enable,
  fullBrowser,
  holdCommit,
  limitStorage,
  off,
  pause,
  paused,
  recipient,
  resume,
  synced,
  unavailable,
} from "./article-annotation-connection-fixture";
import { add, ref, store } from "./article-highlight-store-fixture";
import * as storage from "./storage";

/** Leave a stale reader on A, resume as B, and stall a third reader in B delivery.
 * @returns Three independent openings sharing only one writable notification slot.
 */
async function overlapping() {
  const { f, a: stale, slot, limit } = await fullBrowser("ordinary");
  limit.mockRestore();
  const old = await api().read();
  if (!old.token) throw Error();
  await api().consent(old.generation, { op: "pause", token: old.token });
  const current = f.mount();
  await current.see(paused);
  current.click(resume);
  await current.see(synced);
  f.values.delete(recipient(f.values, ":enrollment"));
  const quota = limitStorage(f, true);
  const stalled = delayed();
  const sibling = f.mount({ deliver: stalled.deliver });
  await vi.waitUntil(() => stalled.deliver.mock.calls.length);
  const pass = stalled.pass();
  if (!pass.checkpoint.token || pass.checkpoint.token === old.token)
    throw Error();
  return {
    f,
    slot,
    stale,
    current,
    stalled,
    sibling,
    pass,
    quota,
    permit: recipient(f.values, pass.checkpoint.token),
    stalePermit: recipient(f.values, old.token),
  };
}

it.each([true, false])(
  "keeps B fenced across overlapping pauses with stale A first %s",
  async (staleFirst) => {
    const { f, slot, stale, current, stalled, sibling, pass, quota, permit } =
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
      expect(f.values.has(permit)).toBe(false);
      await hold.entered();
      await stale.see(pause);
      expect((await api().read()).token).toBe(pass.checkpoint.token);
      expect(f.values.has(permit)).toBe(false);
      expect(check).toThrow();
      sibling.storage(slot);
      expect(signal.aborted).toBe(true);
      await sibling.see("unavailable");
    } finally {
      hold.release();
      stalled.finish();
    }
    await current.see(paused);
    quota.mockRestore();
    current.click(resume);
    await current.see(synced);
    expect((await api().read()).token).not.toBe(pass.checkpoint.token);
    expect(stalled.deliver).toHaveBeenCalledOnce();
  },
);

it("recovers only the latest withdrawal after both clicks and a failed durable write", async () => {
  const { f, slot, stale, current, stalled, sibling, pass, quota } =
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
  quota.mockRestore();
  reopened.click(resume);
  await reopened.see(synced);
  expect((await api().read()).token).not.toBe(pass.checkpoint.token);
});

it("keeps a fresh resume live while cleanup from a stale pause finishes", async () => {
  const { f, slot, stale, current, stalled, sibling, pass, quota } =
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
  quota.mockRestore();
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

it("keeps Pause available without uploading when the token permit is corrupt", async () => {
  const { f, a } = await fullBrowser("ordinary");
  f.values.set(recipient(f.values, "-revoke:"), "malformed");
  const sibling = f.mount();
  await sibling.see("unavailable");
  expect(sibling.deliver.mock.calls.length).toBe(0);
  a.click(pause);
  await a.see(paused);
  expect((await api().read()).token).toBeNull();
});

it("allows delivery of a newer durable enrollment before its notification arrives", async () => {
  const { f, a, slot, limit } = await fullBrowser("enrollment");
  limit.mockRestore();
  const old = await api().read();
  if (!old.token) throw Error();
  await api().consent(old.generation, {
    op: "pause",
    token: old.token,
  });
  const previous = f.values.get(slot);
  if (!previous) throw Error();
  const next = f.mount();
  await next.see(paused);
  next.click(resume);
  await next.see(synced);
  const { token } = await api().read();
  const activation = f.values.get(slot);
  if (!activation) throw Error();
  f.values.set(slot, previous);
  const stalled = delayed();
  const b = f.mount({ deliver: stalled.deliver });
  await vi.waitUntil(() => stalled.deliver.mock.calls.length);
  const pass = stalled.pass();
  expect(pass.checkpoint.token).toBe(token);
  a.click(pause);
  await a.see(pause);
  f.values.set(slot, activation);
  b.storage(slot);
  expect(pass.session.check).not.toThrow();
  stalled.finish();
  await b.see(synced);
});

it.each(["write", "cleanup"])(
  "keeps B withdrawn if it pauses inside stale A's storage %s",
  async (phase) => {
    const { f, slot, stale, current, stalled, sibling, pass, stalePermit } =
      await overlapping();
    const hold = holdCommit();
    const { setItem, removeItem } = f.memory;
    let interleaved = false;
    const interrupt = () => {
      if (interleaved) return;
      interleaved = true;
      current.click(pause);
    };
    if (phase === "write") {
      f.memory.setItem = (key, value) => {
        if (key === slot) interrupt();
        return setItem(key, value);
      };
    } else {
      f.memory.removeItem = (key) => {
        if (key === stalePermit && !f.values.has(key)) interrupt();
        return removeItem(key);
      };
    }
    try {
      stale.click(pause);
      await hold.entered();
      expect(interleaved).toBe(true);
      await stale.see(pause);
      expect((await api().read()).token).toBe(pass.checkpoint.token);
      expect(pass.session.check).toThrow();
      sibling.storage(slot);
      expect(pass.session.signal.aborted).toBe(true);
    } finally {
      hold.release();
      stalled.finish();
    }
    await current.see(paused);
  },
);

it("keeps local edits and allows another explicit opt-in after allocation fails", async () => {
  const f = browser();
  const a = f.mount();
  await a.see(off);
  const quota = limitStorage(f, true);
  a.click(enable);
  await a.see("unavailable");
  expect((await api().read()).journal).toBe("");
  await store.change(add);
  a.changed();
  await a.see(off);
  expect(a.deliver).not.toHaveBeenCalled();
  quota.mockRestore();
  a.click(enable);
  await a.see(synced);
  a.click(pause);
  await a.see(paused);
  const full = limitStorage(f, true);
  a.click(resume);
  await a.see("unavailable");
  expect((await api().read()).token).toBeNull();
  expect(a.deliver).toHaveBeenCalledOnce();
  full.mockRestore();
  a.click(resume);
  await a.see(synced);
  expect(a.deliver).toHaveBeenCalledTimes(2);
});

it("discards a losing permit and never uses it to deliver another article", async () => {
  const f = browser();
  const a = f.mount();
  await a.see(off);
  const token = crypto.randomUUID();
  const other = { ...ref, generation: 2 };
  await api(other).consent(0, { op: "enable", token });
  await store.change(add);
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(token);
  a.click(enable);
  const permit = recipient(f.values, token);
  const b = f.mount({ ref: other });
  await a.see(off);
  await b.see(paused);
  expect(f.values.has(permit)).toBe(false);
  expect((await api().read()).token).toBeNull();
  expect(a.deliver).not.toHaveBeenCalled();
  expect(b.deliver).not.toHaveBeenCalled();
});

it("requires readable permit storage before committing the opt-in", async () => {
  const f = browser();
  const a = f.mount();
  await a.see(off);
  const read = f.memory.getItem;
  const denial = vi.spyOn(f.memory, "getItem").mockImplementation((key) => {
    if (key.includes("-revoke:")) throw Error("Denied");
    return read(key);
  });
  a.click(enable);
  await a.see("unavailable");
  expect((await api().read()).journal).toBe("");
  expect(a.deliver).not.toHaveBeenCalled();
  denial.mockRestore();
  a.click(enable);
  await a.see(synced);
  expect(a.deliver).toHaveBeenCalledOnce();
});
