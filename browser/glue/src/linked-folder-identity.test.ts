import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  discardConnectedCapture,
  readPendingCapture,
  sendLinkedCapture,
  stageConnectedCapture,
} from "./connected-capture";
import { LinkedReplyTimeout } from "./connected-delivery";
import { commitRows, openStore, readCheckpoint } from "./storage";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  linked,
  scope,
  source,
  item,
  type Envelope,
} from "./linked-archive-test-fixture";
import { folder, receipt, title } from "./linked-folder-test-fixture";

await initializeStore({ module_or_path: browserStoreBinary() });
let db: IDBDatabase;
beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

it.each([false, true])(
  "keeps rejecting a different Begin on a saved-only retry after a competing confirmation (timeout %s)",
  async (lost) => {
    const draft = await stageConnectedCapture(
      db,
      linked,
      source,
      folder,
      title,
    );
    const deliver = vi.fn(async (body: string) => {
      const changed = body.replace(source.title, "Different title");
      const { frame } = JSON.parse(changed) as Envelope;
      const capture = {
        begin: new TextEncoder().encode(frame),
        receipt: await receipt(changed),
      };
      const { generation } = await readCheckpoint(db, scope, []);
      await commitRows(db, scope, {
        expected: generation,
        rows: [
          ["pending", null],
          ["saved", { filing: folder, capture }],
        ],
      });
      if (lost) throw new LinkedReplyTimeout("timed out");
      return receipt(body);
    });
    const send = () => sendLinkedCapture(db, linked, { ...draft, deliver });
    await expect(send()).rejects.toThrow(lost ? "timed out" : "changed");
    expect(await readPendingCapture(db, linked)).toBeUndefined();
    await expect(send()).rejects.toThrow("changed");
    expect(deliver).toHaveBeenCalledOnce();
  },
);

it.each(["send", "discard"])(
  "refuses stale %s after replacement with the same ID and folder",
  async (operation) => {
    vi.spyOn(crypto, "randomUUID").mockReturnValue(
      "ab121212-1212-4212-8212-121212121212",
    );
    const first = await stageConnectedCapture(
      db,
      linked,
      source,
      folder,
      title,
    );
    await discardConnectedCapture(
      db,
      linked,
      first.id,
      folder,
      first.beginHash,
    );
    const next = await stageConnectedCapture(
      db,
      linked,
      { ...source, title: "Replacement" },
      folder,
      title,
    );
    expect(first.id).toBe(next.id);
    const deliver = vi.fn(receipt);
    const action =
      operation === "send"
        ? sendLinkedCapture(db, linked, { ...first, deliver })
        : discardConnectedCapture(
            db,
            linked,
            first.id,
            folder,
            first.beginHash,
          );
    await expect(action).rejects.toThrow("changed");
    expect(deliver).not.toHaveBeenCalled();
    expect(await readPendingCapture(db, linked)).toEqual(next);
    expect(await sendLinkedCapture(db, linked, { ...next, deliver })).toBe(
      item,
    );
  },
);

it("fails closed without a folder digest before sending, discarding or recovering", async () => {
  const draft = await stageConnectedCapture(db, linked, source, folder, title);
  const deliver = vi.fn(receipt);
  const missing: { id: string; filing?: "archive" | `folder:${string}` } = {
    id: draft.id,
    filing: folder,
  };
  const send = () => sendLinkedCapture(db, linked, { ...missing, deliver });
  await expect(send()).rejects.toThrow("changed");
  await expect(
    discardConnectedCapture(db, linked, missing.id, missing.filing),
  ).rejects.toThrow("changed");
  expect(deliver).not.toHaveBeenCalled();
  const restored = await readPendingCapture(db, linked);
  if (!restored) throw Error("Missing folder draft");
  expect(restored.beginHash).toBe(draft.beginHash);
  expect(await sendLinkedCapture(db, linked, { ...restored, deliver })).toBe(
    item,
  );
  await expect(send()).rejects.toThrow("changed");
  expect(await sendLinkedCapture(db, linked, { ...draft, deliver })).toBe(item);
  expect(deliver).toHaveBeenCalledOnce();
});
