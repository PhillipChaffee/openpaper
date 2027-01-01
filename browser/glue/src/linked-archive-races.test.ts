import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  discardConnectedCapture,
  readPendingCapture,
  sendLinkedCapture,
  stageConnectedCapture,
} from "./connected-capture";
import { deliverToReader } from "./extension-reader-link";
import { LinkedReplyTimeout } from "./connected-delivery";
import { SessionRejected } from "./session";
import { CaptureConsentError } from "./capture-consent";
import { commitRows, openStore, readCheckpoint, readRow } from "./storage";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  linked,
  readerFrame,
  source,
  scope,
  item,
  filing,
  responses,
  type Envelope,
} from "./linked-archive-test-fixture";

vi.mock("./client", () => ({
  api: {
    scripting: {
      executeScript: async (call: {
        func: (...args: unknown[]) => unknown;
        args?: unknown[];
      }) => [{ result: await call.func(...(call.args ?? [])) }],
    },
  },
}));

await initializeStore({ module_or_path: browserStoreBinary() });
const encode = new TextEncoder();
const lostReply = "reply lost";
let db: IDBDatabase;

beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.close();
});

it.each([false, true])(
  "refuses a competing ordinary confirmation for the same ID (reply lost %s)",
  async (lost) => {
    const draft = await stageConnectedCapture(db, linked, source, filing);
    const deliver = async (body: string) => {
      const { archive, plain } = await responses(body);
      const { frame } = JSON.parse(body) as Envelope;
      const { generation } = await readCheckpoint(db, scope, []);
      await commitRows(db, scope, {
        expected: generation,
        rows: [
          ["pending", null],
          ["saved", { begin: encode.encode(frame), receipt: plain }],
        ],
      });
      if (lost) throw new LinkedReplyTimeout(lostReply);
      return archive;
    };
    await expect(
      sendLinkedCapture(db, linked, { ...draft, deliver }),
    ).rejects.toThrow(lost ? lostReply : "changed");
    expect(await readPendingCapture(db, linked)).toBeUndefined();
  },
);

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

it.each([false, true])(
  "rejects recovery of a competing archive for different bytes with the same ID and item (reply lost %s)",
  async (lost) => {
    const draft = await stageConnectedCapture(db, linked, source, filing);
    const deliver = async (body: string) => {
      const changed = body.replace(source.title, "Other title");
      const { frame } = JSON.parse(changed) as Envelope;
      const { archive } = await responses(changed);
      const { generation } = await readCheckpoint(db, scope, []);
      const snapshot = { begin: encode.encode(frame), receipt: archive };
      await commitRows(db, scope, {
        expected: generation,
        rows: [
          ["pending", null],
          ["saved", { filing, snapshot }],
        ],
      });
      if (lost) throw new LinkedReplyTimeout(lostReply);
      return (await responses(body)).archive;
    };
    await expect(
      sendLinkedCapture(db, linked, { ...draft, deliver }),
    ).rejects.toThrow(lost ? lostReply : "changed");
    expect(await readPendingCapture(db, linked)).toBeUndefined();
  },
);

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

it.each([
  new SessionRejected(),
  new CaptureConsentError(),
  Error("Session changed."),
  Error("No receipt from the reader."),
  Error("Invalid capture receipt bytes."),
  Error("The reader changed. Link the reader again before sending."),
  Error(lostReply),
])(
  "preserves %s even if another tab successfully delivers the same draft",
  async (failure) => {
    const draft = await stageConnectedCapture(db, linked, source, filing);
    const deliver = async () => {
      await sendLinkedCapture(db, linked, {
        ...draft,
        deliver: async (body) => (await responses(body)).archive,
      });
      throw failure;
    };
    await expect(
      sendLinkedCapture(db, linked, { ...draft, deliver }),
    ).rejects.toBe(failure);
  },
);

it("refuses an unwrapped response even after a concurrent delivery succeeds", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  const deliver = async (body: string) => {
    const { archive, plain } = await responses(body);
    await sendLinkedCapture(db, linked, {
      ...draft,
      deliver: () => Promise.resolve(archive),
    });
    return plain;
  };
  await expect(
    sendLinkedCapture(db, linked, { ...draft, deliver }),
  ).rejects.toBeDefined();
});

it("cannot recover a lost reply after switching linked destinations", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  const stale = { ...linked };
  const deliver = async () => {
    await sendLinkedCapture(db, linked, {
      ...draft,
      deliver: async (body) => (await responses(body)).archive,
    });
    stale.linkedOrigin = "https://other.example";
    throw new LinkedReplyTimeout(lostReply);
  };
  await expect(
    sendLinkedCapture(db, stale, { ...draft, deliver }),
  ).rejects.toThrow("changed");
});

it("stores the verified bytes even if the transport overwrites its reply during the commit", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  let expected: Uint8Array | undefined;
  let reply: Uint8Array | undefined;
  const view = {
    ...linked,
    check: () => {
      const original = reply;
      if (!original) return;
      reply = undefined;
      queueMicrotask(() => {
        original.fill(0);
      });
    },
  };
  const deliver = vi.fn(async (body: string) => {
    const { archive } = await responses(body);
    expected = archive.slice();
    reply = archive;
    return archive;
  });
  expect(await sendLinkedCapture(db, view, { ...draft, deliver })).toBe(item);
  const saved = (await readRow(db, scope, "saved")) as {
    snapshot: { receipt: Uint8Array };
  };
  expect(saved.snapshot.receipt).toEqual(expected);
  expect(await sendLinkedCapture(db, linked, { ...draft, deliver })).toBe(item);
  expect(deliver).toHaveBeenCalledOnce();
});

it.each(["empty", "spoof", "replaced", "silent"])(
  "recovers only a genuine timer expiry after a concurrent save (%s frame)",
  async (mode) => {
    const { link, panel } = readerFrame(mode);
    vi.stubGlobal("location", { origin: link.origin });
    vi.stubGlobal("document", { getElementById: () => panel });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const draft = await stageConnectedCapture(db, linked, source, filing);
    const other = vi.fn(
      async (body: string) => (await responses(body)).archive,
    );
    const deliver = vi.fn(async (body: string) => {
      await sendLinkedCapture(db, linked, { ...draft, deliver: other });
      const result = deliverToReader(link, body);
      await Promise.allSettled([result, vi.advanceTimersByTimeAsync(21_000)]);
      return result;
    });
    const result = await sendLinkedCapture(db, linked, {
      ...draft,
      deliver,
    }).catch((error: unknown) => error);
    expect(result).toEqual(
      mode === "silent" ? item : Error("No receipt from the reader."),
    );
    expect(deliver).toHaveBeenCalledOnce();
    expect(other).toHaveBeenCalledOnce();
    expect(await readPendingCapture(db, linked)).toBeUndefined();
  },
);
