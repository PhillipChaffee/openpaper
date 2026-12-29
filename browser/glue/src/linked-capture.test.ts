import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  discardConnectedCapture,
  readPendingCapture,
  receiveLinkedCapture,
  sendConnectedCapture,
  sendLinkedCapture,
  stageConnectedCapture,
  type LinkedCaptureView,
} from "./connected-capture";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import type { Wire } from "./generated/wire";
import { SessionRejected } from "./session";

await initializeStore({ module_or_path: browserStoreBinary() });
const uuid = "12121212-1212-4212-8212-121212121212";
const other = "34343434-3434-4434-8434-343434343434";
const identity = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};
const reader = { identity, check: vi.fn<() => void>() };
const origin = "https://reader.example";
const source = "https://article.example/path";
const form = {
  text: "Read café 🧪",
  title: "Linked article",
  url: source + "?private=1#section",
};
const item = "item:" + other;
const fetcher = vi.fn<typeof fetch>();
const getGrant = vi.fn<() => string>();
let linked: LinkedCaptureView;
let db: IDBDatabase;
let dbName: string;
type Envelope = { epoch: string; frame: string; data: string };
type Begin = { payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } } };

beforeEach(async () => {
  dbName = crypto.randomUUID();
  db = await openStore(dbName, () => {});
  reader.check.mockReset();
  linked = {
    identity: { ...identity },
    check: vi.fn<() => void>(),
    linkedOrigin: origin,
  };
  getGrant
    .mockReset()
    .mockReturnValue(
      JSON.stringify({ device: identity.device, csrf: "synthetic" }),
    );
  vi.stubGlobal("localStorage", { getItem: getGrant });
  vi.stubGlobal("fetch", fetcher.mockReset());
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

/** Produce an independent server response from the delivered original frame.
 * @param body - Immutable capture delivery envelope.
 * @returns Exact synthetic UTF-8 receipt frame.
 */
async function receipt(body: string) {
  const { frame } = JSON.parse(body) as Envelope;
  const { capture, destination } = (JSON.parse(frame) as Begin).payload.Capture
    .Begin;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(frame),
  );
  const hash = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return new TextEncoder().encode(
    " " +
      JSON.stringify({
        version: "v1",
        payload: {
          Receipt: {
            version: "v1",
            destination,
            capture,
            item,
            payload_hash: hash,
          },
        },
      }) +
      "\n",
  );
}

/** Replace the extension transport with a purely synthetic signed-in reader.
 * @param path - Same-origin service endpoint requested by the receiver.
 * @param options - Receiver-owned transport options.
 * @returns Synthetic live session or acknowledgement response.
 */
async function service(
  path: Parameters<typeof fetch>[0],
  options?: RequestInit,
) {
  if (path === "/v1/session") return Response.json(identity);
  if (path !== "/v1/captures" || typeof options?.body !== "string")
    throw Error("Unexpected service traffic");
  return new Response(await receipt(options.body));
}

/** Obtain the canonical linked request by stopping actual delivery after staging.
 * @returns Exact persisted request body.
 */
async function frozenBody() {
  const pending = await stageConnectedCapture(db, linked, form);
  const deliver = vi
    .fn<(body: string) => Promise<Uint8Array>>()
    .mockRejectedValue(Error("paused"));
  await expect(
    sendLinkedCapture(db, linked, { id: pending.id, deliver }),
  ).rejects.toThrow("paused");
  const body = deliver.mock.calls[0]?.[0];
  if (!body) throw Error("Missing linked payload");
  return body;
}

it("keeps linked origins and destinations separate from manual saves and never uses extension credentials", async () => {
  const manual = await stageConnectedCapture(db, reader, form);
  const pending = await stageConnectedCapture(db, linked, form);
  expect(pending.url).toBe(source);
  expect(manual.url).toBe(form.url);
  const second = { ...linked, linkedOrigin: "https://other-reader.example" };
  expect(await readPendingCapture(db, second)).toBeUndefined();
  const foreign = {
    ...linked,
    identity: { ...identity, epoch: "incarnation:" + other },
  };
  expect(await readPendingCapture(db, foreign)).toBeUndefined();
  await expect(discardConnectedCapture(db, second, pending.id)).rejects.toThrow(
    "changed",
  );
  const deliver = vi.fn(receipt);
  await expect(sendConnectedCapture(db, linked, pending.id)).rejects.toThrow(
    "signed-in reader",
  );
  await expect(
    sendLinkedCapture(db, reader as unknown as LinkedCaptureView, {
      id: manual.id,
      deliver,
    }),
  ).rejects.toThrow("Expected linked");
  expect(await sendLinkedCapture(db, linked, { id: pending.id, deliver })).toBe(
    item,
  );
  const sent = deliver.mock.calls[0]?.[0] ?? "";
  expect(Object.keys(JSON.parse(sent) as Envelope)).toEqual([
    "epoch",
    "frame",
    "data",
  ]);
  expect(sent).not.toContain("private");
  expect(sent).not.toContain("synthetic");
  expect(fetcher).not.toHaveBeenCalled();
  expect(getGrant).not.toHaveBeenCalled();
  expect(await readPendingCapture(db, reader)).toEqual(manual);
  expect(await readPendingCapture(db, linked)).toBeUndefined();
});

it("reopens, retries and carries only the exact snapshot and verified raw receipt through the linked transport", async () => {
  const pending = await stageConnectedCapture(db, linked, form);
  fetcher.mockImplementation(service);
  const deliver = vi.fn(async (body: string) => {
    await receiveLinkedCapture(reader, body);
    throw Error("reply lost");
  });
  await expect(
    sendLinkedCapture(db, linked, { id: pending.id, deliver }),
  ).rejects.toThrow("reply lost");
  expect(await readPendingCapture(db, linked)).toEqual(pending);
  db.close();
  db = await openStore(dbName, () => {});
  const retry = vi.fn((body: string) => receiveLinkedCapture(reader, body));
  expect(
    await sendLinkedCapture(db, linked, { id: pending.id, deliver: retry }),
  ).toBe(item);
  const body = retry.mock.calls[0]?.[0] ?? "";
  expect(body).toBe(deliver.mock.calls[0]?.[0]);
  const requests = fetcher.mock.calls.filter(
    ([path]) => path === "/v1/captures",
  );
  expect(requests[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  expect(requests[1]?.[1]?.body).toBe(body);
  expect(requests[0]?.[1]).toEqual({
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": "synthetic",
    },
    signal: requests[0]?.[1]?.signal,
    body,
  });
  expect(await retry.mock.results[0]?.value).toEqual(await receipt(body));
  expect(await readPendingCapture(db, linked)).toBeUndefined();
});

it("rejects spoofed, oversized and noncanonical linked transport envelopes before contacting the service", async () => {
  const body = await frozenBody();
  const envelope = JSON.parse(body) as Envelope;
  const mutants = [
    "",
    "null",
    "{}",
    body + "\n",
    JSON.stringify({ ...envelope, epoch: identity.epoch + "x" }),
    JSON.stringify({ ...envelope, headers: { Authorization: "synthetic" } }),
    JSON.stringify({ ...envelope, endpoint: "https://other.example" }),
    JSON.stringify({ ...envelope, data: "!" }),
    JSON.stringify({ ...envelope, data: envelope.data + "\n" }),
    JSON.stringify({ ...envelope, data: "A".repeat(349_529) }),
    JSON.stringify({ ...envelope, frame: "x".repeat(1_048_577) }),
    JSON.stringify({ ...envelope, frame: "é".repeat(600_000) }),
    "x".repeat(4_194_305),
    "é".repeat(2_097_153),
  ];
  for (const mutant of mutants)
    await expect(receiveLinkedCapture(reader, mutant)).rejects.toBeDefined();
  expect(fetcher).not.toHaveBeenCalled();
  expect(getGrant).not.toHaveBeenCalled();
});

it("rejects a linked Begin that changes the destination or permits unsupported content and metadata", async () => {
  const body = await frozenBody();
  const envelope = JSON.parse(body) as Envelope;
  const frame = JSON.parse(envelope.frame) as Begin;
  const original = frame.payload.Capture.Begin;
  const mutants: Partial<Wire["CaptureEnvelopeV1"]>[] = [
    {
      destination: {
        Connected: {
          server: identity.server,
          account: identity.account,
          library: "library:" + other,
        },
      },
    },
    { kind: "PlainText" },
    { observed_url: source + "?private=1" },
    { observed_url: source + "#fragment" },
    { observed_url: null },
    { observed_url: "https://user@article.example/path" },
    { claimed_canonical: source },
    { payload: { ...original.payload, blob: "0".repeat(64) } },
    {
      payload: {
        ...original.payload,
        chunk_size: original.payload.chunk_size / 2,
      },
    },
  ];
  for (const mutation of mutants) {
    frame.payload.Capture.Begin = { ...original, ...mutation };
    await expect(
      receiveLinkedCapture(
        reader,
        JSON.stringify({ ...envelope, frame: JSON.stringify(frame) }),
      ),
    ).rejects.toBeDefined();
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("rejects stale identity or invalid receipts on the reader side and leaves the extension draft queued", async () => {
  const body = await frozenBody();
  fetcher.mockResolvedValueOnce(
    Response.json({ ...identity, device: "device:" + other }),
  );
  await expect(receiveLinkedCapture(reader, body)).rejects.toBeInstanceOf(
    SessionRejected,
  );
  fetcher.mockResolvedValueOnce(Response.json(identity));
  fetcher.mockResolvedValueOnce(new Response("{"));
  await expect(receiveLinkedCapture(reader, body)).rejects.toBeDefined();
  fetcher.mockImplementation(service);
  const pending = await readPendingCapture(db, linked);
  expect(pending).toBeDefined();
  const id = pending?.id ?? "";
  await expect(
    sendLinkedCapture(db, linked, {
      id,
      deliver: () => Promise.resolve(new Uint8Array(1_048_577)),
    }),
  ).rejects.toThrow("receipt bytes");
  expect(await readPendingCapture(db, linked)).toEqual(pending);
});

it("does not acknowledge a reply after the linked origin changes and safely abandons the exact old selection", async () => {
  const selected = await stageConnectedCapture(db, linked, form);
  const original = { ...linked };
  const otherOrigin = "https://new-reader.example";
  const deliver = async (body: string) => {
    linked.linkedOrigin = otherOrigin;
    return receipt(body);
  };
  await expect(
    sendLinkedCapture(db, linked, { id: selected.id, deliver }),
  ).rejects.toThrow("changed");
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  expect(await readPendingCapture(db, original)).toEqual(selected);
  const fresh = await stageConnectedCapture(db, linked, form);
  await expect(
    discardConnectedCapture(db, linked, selected.id),
  ).rejects.toThrow("changed");
  await discardConnectedCapture(db, original, selected.id);
  expect(await readPendingCapture(db, linked)).toEqual(fresh);
  expect(fetcher).not.toHaveBeenCalled();
});
