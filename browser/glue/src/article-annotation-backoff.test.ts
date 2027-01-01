import { expect, it, vi } from "vitest";
import {
  browser,
  enable,
  off,
  pause,
  sync,
  synced,
} from "./article-annotation-connection-fixture";
import { deliverAnnotations } from "./article-annotation-delivery";
import {
  deliveryFixture,
  localNote,
} from "./article-annotation-delivery-fixture";
import {
  article,
  blockedBody,
  entry,
  first,
  setRoute,
} from "./article-annotation-transport-fixture";
import { sessionKey } from "./session";

const detail = "synthetic service detail";
const limited = () =>
  new Response(detail, { status: 429, headers: { "Retry-After": detail } });

it.each(["session", "capability"] as const)(
  "recognizes a 429 at the initial %s check",
  async (step) => {
    const f = await deliveryFixture();
    const checkpoint = await f.enable();
    f.service[step].mockResolvedValueOnce(limited());
    expect(await f.run()).toEqual({
      status: "rate-limited",
      checkpoint,
      conflicts: [],
    });
    expect(f.service.posts()).toEqual([]);
  },
);

it("keeps non-HTTP errors containing a status code generic", async () => {
  const f = await deliveryFixture();
  await f.enable();
  f.service.session.mockRejectedValueOnce(Error("429"));
  expect((await f.run()).status).toBe("retry");
});

it("discards a rate-limited cookie reply after the reader closes", async () => {
  const f = await deliveryFixture();
  const checkpoint = await f.enable();
  const { response, cancel } = blockedBody(429);
  f.service.session.mockImplementationOnce(() => {
    f.service.controller.abort(Error("reader closed"));
    return Promise.resolve(response);
  });
  await expect(f.run()).rejects.toThrow("reader closed");
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(await f.store.read()).toEqual(checkpoint);
  expect(f.service.posts()).toEqual([]);
});

/** Review a real note conflict in the mounted controls, then limit the selected HTTP step.
 * @param step - Cookie recheck before the assignment or the assignment itself.
 * @returns Mounted controls, durable storage and the stateful fake service.
 */
async function reviewedNote(step: "session" | "set") {
  const f = await deliveryFixture();
  const b = browser();
  const { binding, identity } = f.service.selected;
  b.memory.setItem(
    sessionKey,
    JSON.stringify({ device: identity.device, csrf: "test" }),
  );
  const reader = b.mount({
    db: f.db,
    binding,
    identity,
    ...article,
    deliver: (pass) =>
      deliverAnnotations({
        ...pass,
        committed: (saved, changed) => {
          pass.committed(saved, changed);
          if (step === "session" && pass.decision)
            f.service.session.mockResolvedValueOnce(limited());
        },
      }),
  });
  f.model.save(entry);
  await reader.see(off);
  reader.click(enable);
  await reader.see(synced);
  await f.notes.change({
    op: "edit",
    original: await f.savedNote(),
    note: localNote.note,
  });
  f.model.save({ ...entry, revision: 2, note: "other version" });
  reader.changed();
  await reader.see("Keep this browser’s version");
  if (step === "set") f.model.set.mockReturnValueOnce(limited());
  return { f, reader };
}

it.each(["session", "set"] as const)(
  "keeps a local choice through a 429 from %s and continues only on Sync now",
  async (step) => {
    const { f, reader } = await reviewedNote(step);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      reader.click("Keep this browser’s version");
      await reader.see("Wait a minute");
      const status = reader.panel
        .all("p")
        .find((p) => p.attributes.get("role") === "status");
      expect(status?.textContent).toBe(
        "The server is limiting requests. Your changes are saved in this browser. Wait a minute, then select Sync now.",
      );
      expect(reader.panel.text).not.toContain(detail);
      expect(reader.panel.button(pause).disabled).toBe(false);
      expect(reader.panel.button(sync).disabled).toBe(false);
      const checkpoint = await f.store.read();
      expect((await f.notes.read())[0]?.note).toBe(localNote.note);
      expect(f.service.fetcher.mock.lastCall?.[0]).toBe(
        step === "session" ? "/v1/session" : setRoute,
      );
      expect(f.model.set).toHaveBeenCalledTimes(step === "session" ? 0 : 1);
      const requests = f.service.fetcher.mock.calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(f.service.fetcher).toHaveBeenCalledTimes(requests);
      expect(await f.store.read()).toEqual(checkpoint);
    } finally {
      vi.useRealTimers();
    }
    reader.click(sync);
    await reader.see(synced);
    expect(f.model.rows.get(first)).toMatchObject({
      revision: 3,
      note: localNote.note,
    });
  },
);

it("does not report a pending write after a 429 before the first set and local removal", async () => {
  const f = await deliveryFixture();
  const [original] = await f.notes.change(localNote);
  expect.assert(original);
  await f.enable();
  f.committed.mockImplementationOnce(() => {
    f.service.session.mockResolvedValueOnce(limited());
  });
  expect((await f.run()).status).toBe("rate-limited");
  expect(f.service.fetcher.mock.lastCall?.[0]).toBe("/v1/session");
  await f.notes.change({ op: "remove", original });
  const removed = await f.store.read();
  const result = { status: "uncertain", conflicts: [], checkpoint: removed };
  expect(await f.run()).toEqual(result);
  expect(await f.run()).toEqual(result);
  expect(await f.notes.read()).toEqual([]);
  expect(f.model.set).not.toHaveBeenCalled();
});
