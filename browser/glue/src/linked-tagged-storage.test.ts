import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { LinkedReplyTimeout } from "./connected-delivery";
import {
  discardConnectedCapture,
  readPendingCapture,
  readPendingCheckpoint,
  sendLinkedCapture,
  stageConnectedCapture,
  type LinkedCaptureView,
} from "./connected-capture";
import { captureTagSelection } from "./connected-capture-tags";
import {
  linked,
  reader,
  item,
  scope,
  source,
  type Envelope,
} from "./linked-archive-test-fixture";
import {
  first,
  filing,
  other,
  stage,
  tagTitles,
  taggedReceipt,
} from "./linked-tagged-test-fixture";
import { folder } from "./linked-folder-test-fixture";
import { commitRows, openStore, readCheckpoint, readRow } from "./storage";
await initializeStore({ module_or_path: browserStoreBinary() });
const encoder = new TextEncoder();
let db: IDBDatabase;
beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
});
afterEach(() => {
  db.close();
});
it("rejects local, mismatched, sparse and mixed staging input", async () => {
  for (const labels of [
    undefined,
    [],
    [tagTitles[0]],
    Array<unknown>(2),
    Object.assign([...tagTitles], { extra: true }),
    ["", "label"],
  ]) {
    await expect(
      stageConnectedCapture(db, linked, source, filing, labels as string[]),
    ).rejects.toBeDefined();
  }
  await expect(
    stageConnectedCapture(
      db,
      reader as LinkedCaptureView,
      source,
      filing,
      tagTitles,
    ),
  ).rejects.toBeDefined();
  await expect(
    Reflect.apply(stageConnectedCapture, undefined, [
      db,
      linked,
      source,
      filing,
      tagTitles,
      "extra",
    ]),
  ).rejects.toBeDefined();
  await expect(
    stageConnectedCapture(
      db,
      linked,
      source,
      folder,
      tagTitles as unknown as string,
    ),
  ).rejects.toBeDefined();
});

it("shares one pending slot and binds retry and discard to the original tags and Begin", async () => {
  const draft = await stage(db);
  await expect(stageConnectedCapture(db, linked, source)).rejects.toThrow(
    "Retry",
  );
  for (const [target, hash] of [
    [other, draft.beginHash],
    [filing, "wrong"],
  ] as const) {
    const deliver = vi.fn(taggedReceipt);
    await expect(
      sendLinkedCapture(db, linked, {
        ...draft,
        filing: target,
        beginHash: hash,
        deliver,
      }),
    ).rejects.toThrow("changed");
    await expect(
      discardConnectedCapture(db, linked, draft.id, target, hash),
    ).rejects.toThrow("changed");
    expect(deliver).not.toHaveBeenCalled();
  }
  const missing: { id: string; filing?: typeof filing | "archive" } = {
    id: draft.id,
    filing,
  };
  const deliver = vi.fn(taggedReceipt);
  await expect(
    sendLinkedCapture(db, linked, { ...missing, deliver }),
  ).rejects.toThrow("changed");
  await expect(
    discardConnectedCapture(db, linked, draft.id, missing.filing),
  ).rejects.toThrow("changed");
  expect(deliver).not.toHaveBeenCalled();
  await discardConnectedCapture(db, linked, draft.id, filing, draft.beginHash);
  const local = await stageConnectedCapture(db, reader, { ...source });
  expect(local).not.toHaveProperty("filing");
});

it("rejects edited markers, labels, binding and mixed rows before delivery", async () => {
  const draft = await stage(db);
  const row = (await readRow(db, scope, "pending")) as object;
  const deliver = vi.fn(taggedReceipt);
  for (const change of [
    { tagTitles: [...tagTitles].reverse() },
    { filing: other },
    { tagTitles: undefined },
    { tagTitles: Array<unknown>(2) },
    { filing: folder },
    { filing: "archive" },
    { filing: undefined },
    { extra: 0 },
    { binding: "changed" },
  ]) {
    const { generation } = await readCheckpoint(db, scope, []);
    await commitRows(db, scope, {
      expected: generation,
      rows: [["pending", { ...row, ...change }]],
    });
    await expect(readPendingCapture(db, linked)).rejects.toBeDefined();
    await expect(
      sendLinkedCapture(db, linked, { ...draft, deliver }),
    ).rejects.toBeDefined();
  }
  expect(deliver).not.toHaveBeenCalled();
});

it.each(["changed Begin", "changed tags"])(
  "rejects %s during timeout recovery and on subsequent retry",
  async (change) => {
    const draft = await stage(db);
    const changedTags = change === "changed tags";
    const deliver = vi.fn(async (body: string) => {
      const changed =
        change === "changed Begin"
          ? body.replace(source.title, "replacement")
          : body;
      const { frame } = JSON.parse(changed) as Envelope;
      const tagged = {
        begin: encoder.encode(frame),
        receipt: await taggedReceipt(
          changed,
          changedTags ? [first] : undefined,
        ),
      };
      const { generation } = await readCheckpoint(db, scope, []);
      await commitRows(db, scope, {
        expected: generation,
        rows: [
          ["pending", null],
          ["saved", { filing: changedTags ? other : filing, tagged }],
        ],
      });
      throw new LinkedReplyTimeout("timed out");
    });
    await expect(
      sendLinkedCapture(db, linked, { ...draft, deliver }),
    ).rejects.toThrow("timed out");
    await expect(
      sendLinkedCapture(db, linked, { ...draft, deliver }),
    ).rejects.toThrow("changed");
    expect(deliver).toHaveBeenCalledOnce();
  },
);

it("rejects saved rows with display labels, a downgraded marker or a receipt for different tags", async () => {
  const draft = await stage(db);
  await sendLinkedCapture(db, linked, { ...draft, deliver: taggedReceipt });
  const row = (await readRow(db, scope, "saved")) as object;
  const deliver = vi.fn(taggedReceipt);
  for (const change of [
    { tagTitles },
    { filing: folder },
    { filing: "archive" },
    { filing: undefined },
    { filing: other },
  ]) {
    const { generation } = await readCheckpoint(db, scope, []);
    await commitRows(db, scope, {
      expected: generation,
      rows: [["saved", { ...row, ...change }]],
    });
    const target = change.filing === other ? other : filing;
    await expect(
      sendLinkedCapture(db, linked, { ...draft, filing: target, deliver }),
    ).rejects.toBeDefined();
  }
  expect(deliver).not.toHaveBeenCalled();
});

it.each([true, false])(
  "recovers the same tagged receipt after a competing confirmation (timeout %s)",
  async (lost) => {
    const draft = await stage(db);
    const { generation } = await readPendingCheckpoint(db, linked);
    const view = { ...linked, expectedQueueGeneration: generation };
    const deliver = async (body: string) => {
      await sendLinkedCapture(db, linked, { ...draft, deliver: taggedReceipt });
      if (lost) throw new LinkedReplyTimeout("timed out");
      return taggedReceipt(body);
    };
    expect(await sendLinkedCapture(db, view, { ...draft, deliver })).toBe(item);
    expect(await readPendingCapture(db, linked)).toBeUndefined();
  },
);

it("rejects stale tagged staging when the caller removes its review fence during the read", async () => {
  const { generation: reviewed } = await readPendingCheckpoint(db, linked);
  const firstDraft = await stage(db);
  await discardConnectedCapture(
    db,
    linked,
    firstDraft.id,
    filing,
    firstDraft.beginHash,
  );
  const before = await readPendingCheckpoint(db, linked);
  const view: LinkedCaptureView = {
    ...linked,
    expectedQueueGeneration: reviewed,
  };
  const starting = stageConnectedCapture(db, view, source, filing, tagTitles);
  delete view.expectedQueueGeneration;
  await expect(starting).rejects.toThrow("changed");
  expect(await readPendingCheckpoint(db, linked)).toEqual(before);
});

it.each(["send", "discard"])(
  "rejects a stale tagged %s after the caller replaces its review fence",
  async (operation) => {
    const { generation: reviewed } = await readPendingCheckpoint(db, linked);
    const draft = await stage(db);
    const before = await readPendingCheckpoint(db, linked);
    const view = { ...linked, expectedQueueGeneration: reviewed };
    const deliver = vi.fn(taggedReceipt);
    const action =
      operation === "send"
        ? sendLinkedCapture(db, view, { ...draft, deliver })
        : discardConnectedCapture(db, view, draft.id, filing, draft.beginHash);
    view.expectedQueueGeneration = before.generation;
    await expect(action).rejects.toThrow("changed");
    expect(deliver).not.toHaveBeenCalled();
    expect(await readPendingCheckpoint(db, linked)).toEqual(before);
  },
);

it("keeps the replacement when the original tagged draft is discarded during delivery", async () => {
  const draft = await stage(db);
  const { generation } = await readPendingCheckpoint(db, linked);
  const view = { ...linked, expectedQueueGeneration: generation };
  const deliver = async (body: string) => {
    await discardConnectedCapture(db, view, draft.id, filing, draft.beginHash);
    await stageConnectedCapture(db, linked, source, other, ["New selection"]);
    return taggedReceipt(body);
  };
  await expect(
    sendLinkedCapture(db, view, { ...draft, deliver }),
  ).rejects.toThrow("generation changed");
  const replacement = await readPendingCapture(db, linked);
  expect(replacement?.filing).toBe(other);
  expect(replacement?.id).not.toBe(draft.id);
  expect(await readRow(db, scope, "saved")).toBeUndefined();
});

it("binds the maximum dense selection with escaped labels within the Wasm digest chunk limit", async () => {
  const choices = Array.from({ length: 64 }, (_, index) => ({
    id:
      "tag:" +
      (index + 1).toString(16).padStart(8, "0") +
      "-1111-4111-8111-111111111111",
    title: '"'.repeat(512),
  }));
  const chosen = captureTagSelection(choices);
  const draft = await stageConnectedCapture(
    db,
    linked,
    source,
    chosen.filing,
    chosen.tagTitles,
  );
  expect(await readPendingCapture(db, linked)).toEqual(draft);
});
