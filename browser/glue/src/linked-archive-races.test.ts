import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  discardConnectedCapture,
  readPendingCapture,
  sendLinkedCapture,
  stageConnectedCapture,
} from "./connected-capture";
import { commitRows, openStore, readCheckpoint } from "./storage";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  linked,
  source,
  scope,
  item,
  filing,
  responses,
  type Envelope,
} from "./linked-archive-test-fixture";

await initializeStore({ module_or_path: browserStoreBinary() });
const encode = new TextEncoder();
let db: IDBDatabase;

beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
});

afterEach(() => {
  db.close();
});

it("refuses a competing ordinary confirmation for the same ID", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  const deliver = async (body: string) => {
    const { archive, plain } = await responses(body);
    const { frame } = JSON.parse(body) as Envelope;
    const { generation } = await readCheckpoint(db, scope, []);
    await commitRows(db, scope, {
      expected: generation,
      rows: [["saved", { begin: encode.encode(frame), receipt: plain }]],
    });
    return archive;
  };
  await expect(
    sendLinkedCapture(db, linked, { ...draft, deliver }),
  ).rejects.toBeDefined();
  expect(await readPendingCapture(db, linked)).toEqual(draft);
});

it("accepts the same archived item from concurrent tabs and rejects a changed reader", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  const stale = { ...linked };
  await expect(
    sendLinkedCapture(db, stale, {
      ...draft,
      deliver: async (body) => {
        stale.linkedOrigin = "https://other.example";
        return (await responses(body)).archive;
      },
    }),
  ).rejects.toThrow("changed");
  expect(await readPendingCapture(db, linked)).toEqual(draft);
  const deliver = async (body: string) => (await responses(body)).archive;
  const second = async (body: string) => {
    expect(await sendLinkedCapture(db, linked, { ...draft, deliver })).toBe(
      item,
    );
    return deliver(body);
  };
  expect(
    await sendLinkedCapture(db, linked, { ...draft, deliver: second }),
  ).toBe(item);
  expect(await readPendingCapture(db, linked)).toBeUndefined();
});

it("leaves a new ordinary draft intact when a discarded archive finally replies", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  const deliver = async (body: string) => {
    await discardConnectedCapture(db, linked, draft.id, filing);
    await stageConnectedCapture(db, linked, { ...source, title: "Newer" });
    return (await responses(body)).archive;
  };
  await expect(
    sendLinkedCapture(db, linked, { ...draft, deliver }),
  ).rejects.toThrow("generation changed");
  const latest = await readPendingCapture(db, linked);
  expect(latest?.title).toBe("Newer");
  expect(latest).not.toHaveProperty("filing");
});

it("rejects recovery of a competing archive for different bytes with the same ID and item", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  const deliver = async (body: string) => {
    const changed = body.replace(source.title, "Other title");
    const { frame } = JSON.parse(changed) as Envelope;
    const { archive } = await responses(changed);
    const { generation } = await readCheckpoint(db, scope, []);
    const snapshot = { begin: encode.encode(frame), receipt: archive };
    await commitRows(db, scope, {
      expected: generation,
      rows: [["saved", { filing, snapshot }]],
    });
    return (await responses(body)).archive;
  };
  await expect(
    sendLinkedCapture(db, linked, { ...draft, deliver }),
  ).rejects.toThrow("changed");
  expect(await readPendingCapture(db, linked)).toEqual(draft);
});

it("rejects a matching saved archive when the same ID is still pending as an ordinary draft", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  const deliver = async (body: string) => {
    const { frame } = JSON.parse(body) as Envelope;
    const { archive } = await responses(body);
    const { generation } = await readCheckpoint(db, scope, []);
    const begin = encode.encode(frame);
    await commitRows(db, scope, {
      expected: generation,
      rows: [
        ["pending", { begin, bytes: encode.encode(source.text) }],
        ["saved", { filing, snapshot: { begin, receipt: archive } }],
      ],
    });
    return archive;
  };
  const send = () => sendLinkedCapture(db, linked, { ...draft, deliver });
  await expect(send()).rejects.toThrow("changed");
  await expect(send()).rejects.toThrow("changed");
  expect(await readPendingCapture(db, linked)).not.toHaveProperty("filing");
});

it("rejects a saved archive from a plaintext acquisition even when the ID and destination match", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  const deliver = async (body: string) => {
    const other = body.replace("BrowserSnapshot", "PlainText");
    const { frame } = JSON.parse(other) as Envelope;
    const { archive } = await responses(other);
    const { generation } = await readCheckpoint(db, scope, []);
    const snapshot = { begin: encode.encode(frame), receipt: archive };
    await commitRows(db, scope, {
      expected: generation,
      rows: [
        ["pending", null],
        ["saved", { filing, snapshot }],
      ],
    });
    throw Error("lost reply");
  };
  const send = () => sendLinkedCapture(db, linked, { ...draft, deliver });
  await expect(send()).rejects.toThrow("lost reply");
  await expect(send()).rejects.toThrow("changed");
});
