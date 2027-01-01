import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  discardConnectedCapture,
  readPendingCapture,
  receiveLinkedCapture,
  sendLinkedCapture,
  stageConnectedCapture,
  type LinkedCaptureView,
} from "./connected-capture";
import { commitRows, openStore, readCheckpoint, readRow } from "./storage";
import { SessionRejected } from "./session";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  reader,
  linked,
  source,
  scope,
  url,
  uuid,
  item,
  session,
  endpoint,
  filing,
  identity,
  responses,
  service,
  type Envelope,
} from "./linked-archive-test-fixture";

await initializeStore({ module_or_path: browserStoreBinary() });
const fetcher = vi.fn<typeof fetch>();
const encode = new TextEncoder();
const decode = new TextDecoder();
let db: IDBDatabase;
beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
  vi.stubGlobal("localStorage", {
    getItem: () =>
      JSON.stringify({ device: identity.device, csrf: "synthetic" }),
  });
  vi.stubGlobal("fetch", fetcher.mockReset());
});

afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

/** Obtain the request the extension would send, leaving the draft pending.
 * @returns Frozen request and selected action.
 */
async function staged() {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  const deliver = vi
    .fn<(body: string) => Promise<Uint8Array>>()
    .mockRejectedValue(Error("paused"));
  await expect(
    sendLinkedCapture(db, linked, { ...draft, deliver }),
  ).rejects.toThrow("paused");
  const body = deliver.mock.calls[0]?.[0];
  if (!body) throw Error("Missing request");
  return { draft, body };
}

it("replays the original archive request after a lost confirmation and recovers only its selected receipt", async () => {
  const draft = await stageConnectedCapture(db, linked, source, filing);
  expect(draft).toEqual({ ...source, id: draft.id, url, filing });
  const archive = await readRow(db, scope, "pending");
  expect(archive).not.toHaveProperty("begin");
  expect(archive).not.toHaveProperty("bytes");
  fetcher.mockImplementation(service);
  const deliver = vi.fn((body: string) => receiveLinkedCapture(reader, body));
  await expect(
    sendLinkedCapture(db, linked, {
      ...draft,
      deliver: async (body) => {
        await deliver(body);
        throw Error("lost confirmation");
      },
    }),
  ).rejects.toThrow("lost confirmation");
  const name = db.name;
  db.close();
  db = await openStore(name, () => {});
  expect(await readPendingCapture(db, linked)).toEqual(draft);
  expect(await sendLinkedCapture(db, linked, { ...draft, deliver })).toBe(item);
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  const body = deliver.mock.calls[0]?.[0] ?? "";
  const { epoch, frame, data } = JSON.parse(body) as Envelope;
  expect(body).toBe(JSON.stringify({ epoch, frame, data, filing }));
  expect(body).not.toContain("private");
  expect(body).not.toContain("secret");
  expect(deliver.mock.calls).toEqual([[body], [body]]);
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
    session,
    endpoint,
    session,
    endpoint,
  ]);
  expect(fetcher.mock.calls[3]?.[1]).toMatchObject({
    method: "POST",
    body,
    credentials: "same-origin",
    redirect: "error",
    headers: {
      "X-CSRF-Token": "synthetic",
      "Openpaper-Version": "1",
      "Openpaper-Schema": "1",
      "Content-Type": "application/json",
    },
  });
  expect(await deliver.mock.results[1]?.value).toEqual(
    (await responses(body)).archive,
  );
  const newer = await stageConnectedCapture(db, linked, source);
  expect(await sendLinkedCapture(db, linked, { ...draft, deliver })).toBe(item);
  await expect(
    sendLinkedCapture(db, linked, { id: draft.id, deliver }),
  ).rejects.toThrow("changed");
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(await readPendingCapture(db, linked)).toEqual(newer);
});

it("rejects noncanonical archive shapes and excluded metadata before opening a session", async () => {
  const { body } = await staged();
  const { epoch, frame, data } = JSON.parse(body) as Envelope;
  for (const malformed of [
    JSON.stringify({ filing, epoch, frame, data }),
    JSON.stringify({ epoch, frame, data, filing: null }),
    JSON.stringify({ epoch, frame, data, filing: "inbox" }),
    JSON.stringify({ epoch, frame, data, filing, extra: true }),
    body.replace('"filing"', '"filing":"archive","filing"'),
    body.replace(url, source.url),
    body.replace("BrowserSnapshot", "PlainText"),
  ])
    await expect(receiveLinkedCapture(reader, malformed)).rejects.toBeDefined();
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([404, 400])(
  "keeps archive queued when the service returns %i",
  async (status) => {
    const { draft } = await staged();
    fetcher
      .mockResolvedValueOnce(Response.json(identity))
      .mockResolvedValueOnce(new Response(null, { status }));
    await expect(
      sendLinkedCapture(db, linked, {
        ...draft,
        deliver: (body) => receiveLinkedCapture(reader, body),
      }),
    ).rejects.toThrow(String(status));
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      session,
      endpoint,
    ]);
    expect(await readPendingCapture(db, linked)).toEqual(draft);
  },
);

it("independently rejects unwrapped, wrong and duplicate filing acknowledgements at both ends", async () => {
  const { draft, body } = await staged();
  const { plain, archive } = await responses(body);
  for (const invalid of [
    plain,
    encode.encode(decode.decode(archive).replace(filing, "inbox")),
    encode.encode(
      decode
        .decode(archive)
        .replace('"receipt"', '"filing":"archive","receipt"'),
    ),
    encode.encode(decode.decode(archive).replace(draft.id, "capture:" + uuid)),
  ]) {
    fetcher
      .mockResolvedValueOnce(Response.json(identity))
      .mockResolvedValueOnce(new Response(invalid));
    await expect(receiveLinkedCapture(reader, body)).rejects.toBeDefined();
    await expect(
      sendLinkedCapture(db, linked, {
        ...draft,
        deliver: () => Promise.resolve(invalid),
      }),
    ).rejects.toBeDefined();
  }
  expect(await readPendingCapture(db, linked)).toEqual(draft);
});

it("requires exact filing to send or discard and never upgrades existing untagged records", async () => {
  const deliver = vi.fn(async (body: string) => (await responses(body)).plain);
  const input = { ...source, filing };
  const manual = await stageConnectedCapture(db, reader, input);
  expect(manual).not.toHaveProperty("filing");
  const old = await stageConnectedCapture(db, linked, input);
  expect(old).not.toHaveProperty("filing");
  await expect(
    stageConnectedCapture(db, linked, source, filing),
  ).rejects.toThrow("Retry");
  await expect(
    sendLinkedCapture(db, linked, { ...old, filing, deliver }),
  ).rejects.toThrow("changed");
  await expect(
    discardConnectedCapture(db, linked, old.id, filing),
  ).rejects.toThrow("changed");
  expect(await readPendingCapture(db, linked)).toEqual(old);
  expect(await sendLinkedCapture(db, linked, { ...old, deliver })).toBe(item);
  expect(await sendLinkedCapture(db, linked, { ...old, deliver })).toBe(item);
  await expect(
    sendLinkedCapture(db, linked, { ...old, filing, deliver }),
  ).rejects.toThrow("changed");
  const draft = await stageConnectedCapture(db, linked, source, filing);
  await expect(stageConnectedCapture(db, linked, source)).rejects.toThrow(
    "Retry",
  );
  await expect(
    sendLinkedCapture(db, linked, { id: draft.id, deliver }),
  ).rejects.toThrow("changed");
  await expect(discardConnectedCapture(db, linked, draft.id)).rejects.toThrow(
    "changed",
  );
  expect(deliver).toHaveBeenCalledOnce();
  expect(await readPendingCapture(db, linked)).toEqual(draft);
  await discardConnectedCapture(db, linked, draft.id, filing);
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  expect(await readPendingCapture(db, reader)).toEqual(manual);
});

it("refuses archive actions outside the extension and invalid opt-ins", async () => {
  await expect(
    stageConnectedCapture(db, reader as LinkedCaptureView, source, filing),
  ).rejects.toBeDefined();
  await expect(
    stageConnectedCapture(db, linked, source, "other" as "archive"),
  ).rejects.toBeDefined();
  expect(await readPendingCapture(db, reader)).toBeUndefined();
  expect(await readPendingCapture(db, linked)).toBeUndefined();
});

it("refuses damaged or mixed queue formats without treating them as ordinary snapshots", async () => {
  const { draft, body } = await staged();
  const { frame } = JSON.parse(body) as Envelope;
  const legacy = {
    begin: encode.encode(frame),
    bytes: encode.encode(source.text),
  };
  const row = (await readRow(db, scope, "pending")) as object;
  const deliver = vi.fn(async () => (await responses(body)).plain);
  for (const malformed of [
    { ...row, filing: "other" },
    { ...row, filing: undefined },
    { ...legacy, filing },
    { ...legacy, filing: false },
    { ...legacy, ...row },
    { ...legacy, bytes: null },
    false,
  ]) {
    const { generation } = await readCheckpoint(db, scope, []);
    await commitRows(db, scope, {
      expected: generation,
      rows: [["pending", malformed]],
    });
    await expect(readPendingCapture(db, linked)).rejects.toBeDefined();
    await expect(
      sendLinkedCapture(db, linked, { id: draft.id, deliver }),
    ).rejects.toBeDefined();
  }
  expect(deliver).not.toHaveBeenCalled();
});

it("refuses archive delivery after a device change without submitting the draft", async () => {
  const { draft } = await staged();
  fetcher.mockResolvedValueOnce(
    Response.json({
      ...identity,
      device: "device:" + crypto.randomUUID(),
    }),
  );
  await expect(
    sendLinkedCapture(db, linked, {
      ...draft,
      deliver: (body) => receiveLinkedCapture(reader, body),
    }),
  ).rejects.toBeInstanceOf(SessionRejected);
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([session]);
  expect(await readPendingCapture(db, linked)).toEqual(draft);
});
