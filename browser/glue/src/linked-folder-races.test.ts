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
  item,
  linked,
  scope,
  source,
  type Envelope,
} from "./linked-archive-test-fixture";
import { folder, other, receipt, title } from "./linked-folder-test-fixture";

await initializeStore({ module_or_path: browserStoreBinary() });
let db: IDBDatabase;
const timeout = new LinkedReplyTimeout("Reply timed out");

beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
});

afterEach(() => {
  db.close();
});

it("grants only one pending slot when two tabs choose different folders with identical labels", async () => {
  const outcomes = await Promise.allSettled([
    stageConnectedCapture(db, linked, source, folder, title),
    stageConnectedCapture(db, linked, source, other, title),
  ]);
  const winners = outcomes.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  expect(winners).toHaveLength(1);
  expect(await readPendingCapture(db, linked)).toEqual(winners[0]);
  await expect(stageConnectedCapture(db, linked, source)).rejects.toThrow(
    "Retry",
  );
  await expect(
    stageConnectedCapture(db, linked, source, "archive"),
  ).rejects.toThrow("Retry");
});

it("keeps the newer folder draft after the first is discarded during delivery", async () => {
  const first = await stageConnectedCapture(db, linked, source, folder, title);
  const deliver = async (body: string) => {
    await discardConnectedCapture(
      db,
      linked,
      first.id,
      folder,
      first.beginHash,
    );
    await stageConnectedCapture(db, linked, source, other, title);
    return receipt(body);
  };
  await expect(
    sendLinkedCapture(db, linked, { ...first, deliver }),
  ).rejects.toThrow("generation changed");
  const current = await readPendingCapture(db, linked);
  expect(current?.filing).toBe(other);
  expect(current?.id).not.toBe(first.id);
  await expect(
    discardConnectedCapture(db, linked, first.id, other, first.beginHash),
  ).rejects.toThrow("changed");
  expect(await readPendingCapture(db, linked)).toEqual(current);
});

it.each([false, true])(
  "accepts a concurrent confirmation of the same folder, even if the reply times out (%s)",
  async (lost) => {
    const draft = await stageConnectedCapture(
      db,
      linked,
      source,
      folder,
      title,
    );
    const confirmed = vi.fn(receipt);
    const deliver = async (body: string) => {
      await sendLinkedCapture(db, linked, { ...draft, deliver: confirmed });
      if (lost) throw timeout;
      return receipt(body);
    };
    expect(await sendLinkedCapture(db, linked, { ...draft, deliver })).toBe(
      item,
    );
    expect(confirmed).toHaveBeenCalledOnce();
    expect(await readPendingCapture(db, linked)).toBeUndefined();
  },
);

it.each([false, true])(
  "rejects a competing acknowledgement for another folder with the same ID, Begin and item (timeout %s)",
  async (lost) => {
    const draft = await stageConnectedCapture(
      db,
      linked,
      source,
      folder,
      title,
    );
    const deliver = async (body: string) => {
      const { frame } = JSON.parse(body) as Envelope;
      const capture = {
        begin: new TextEncoder().encode(frame),
        receipt: await receipt(body, other),
      };
      const { generation } = await readCheckpoint(db, scope, []);
      await commitRows(db, scope, {
        expected: generation,
        rows: [
          ["pending", null],
          ["saved", { filing: other, capture }],
        ],
      });
      if (lost) throw timeout;
      return receipt(body);
    };
    await expect(
      sendLinkedCapture(db, linked, { ...draft, deliver }),
    ).rejects.toThrow(lost ? timeout : "changed");
    const retry = vi.fn(receipt);
    await expect(
      sendLinkedCapture(db, linked, { ...draft, deliver: retry }),
    ).rejects.toThrow("changed");
    expect(
      await sendLinkedCapture(db, linked, {
        ...draft,
        filing: other,
        deliver: retry,
      }),
    ).toBe(item);
    expect(retry).not.toHaveBeenCalled();
  },
);

it("never recovers a receipt whose stored folder disagrees with the original acknowledgement", async () => {
  const draft = await stageConnectedCapture(db, linked, source, folder, title);
  await sendLinkedCapture(db, linked, { ...draft, deliver: receipt });
  const { generation, values } = await readCheckpoint(db, scope, ["saved"]);
  const stored = values[0] as object;
  await commitRows(db, scope, {
    expected: generation,
    rows: [["saved", { ...stored, filing: other }]],
  });
  const deliver = vi.fn(receipt);
  await expect(
    sendLinkedCapture(db, linked, { ...draft, filing: other, deliver }),
  ).rejects.toBeDefined();
  expect(deliver).not.toHaveBeenCalled();
});

it("rejects an expired destination even after receiving the requested folder acknowledgement", async () => {
  const selected = { ...linked, identity: { ...linked.identity } };
  const draft = await stageConnectedCapture(
    db,
    selected,
    source,
    folder,
    title,
  );
  const deliver = async (body: string) => {
    selected.identity.epoch = "incarnation:" + crypto.randomUUID();
    return receipt(body);
  };
  await expect(
    sendLinkedCapture(db, selected, { ...draft, deliver }),
  ).rejects.toThrow("changed");
  expect(await readPendingCapture(db, selected)).toBeUndefined();
  expect(await readPendingCapture(db, linked)).toEqual(draft);
});

it("does not convert an untagged Inbox retry into a folder delivery", async () => {
  const old = await stageConnectedCapture(db, linked, source);
  const deliver = vi.fn(receipt);
  await expect(
    sendLinkedCapture(db, linked, {
      ...old,
      filing: folder,
      beginHash: "0".repeat(64),
      deliver,
    }),
  ).rejects.toThrow("changed");
  await expect(
    discardConnectedCapture(db, linked, old.id, folder, "0".repeat(64)),
  ).rejects.toThrow("changed");
  expect(await readPendingCapture(db, linked)).toEqual(old);
  expect(deliver).not.toHaveBeenCalled();
});
