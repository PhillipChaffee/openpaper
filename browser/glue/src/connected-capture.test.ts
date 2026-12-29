import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  discardConnectedCapture,
  readPendingCapture,
  sendConnectedCapture,
  stageConnectedCapture,
} from "./connected-capture";
import { SessionRejected } from "./session";
import type { Wire } from "./generated/wire";

await initializeStore({ module_or_path: browserStoreBinary() });
const uuid = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const destination = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
};
const identity = {
  ...destination,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};
const article = {
  text: '\uFEFFRead café 🏛\n\nQuote "here".',
  title: "A title 🏛",
  url: "https://example.test/path?edition=1#page",
};
const item = "item:" + other;
const fetcher = vi.fn<typeof fetch>();
const check = vi.fn<() => void>();
const view = { identity, check };
let db: IDBDatabase;
let dbName: string;
let localGrant: string | null;

beforeEach(async () => {
  dbName = crypto.randomUUID();
  db = await openStore(dbName, () => {});
  check.mockReset();
  localGrant = JSON.stringify({ device: identity.device, csrf: "synthetic" });
  vi.stubGlobal("localStorage", { getItem: () => localGrant });
  vi.stubGlobal("fetch", fetcher.mockReset());
});

afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

type Envelope = { epoch: string; frame: string; data: string };
type Begin = { payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } } };

/** Decode all three expected HTTP strings without using the adapter's encoder.
 * @param input - Fake fetch request options.
 * @returns Parsed transport envelope.
 */
function envelope(input?: RequestInit) {
  if (typeof input?.body !== "string") throw Error("Missing test request body");
  return JSON.parse(input.body) as Envelope;
}

/** Derive an independent server-shaped reply from the exact received Begin.
 * @param input - Fake fetch request options.
 * @returns Receipt bound to the immutable request and the synthetic item.
 */
async function receipt(input?: RequestInit) {
  const { frame } = envelope(input);
  const { capture, destination } = (JSON.parse(frame) as Begin).payload.Capture
    .Begin;
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(frame),
  );
  const payload_hash = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return { version: "v1", capture, destination, item, payload_hash } as const;
}

/** Build the exact successful HTTP reply shape.
 * @param value - Typed server receipt or mutant used by a negative test.
 * @returns Synthetic same-origin response.
 */
function reply(value: Wire["CaptureReceiptV1"]) {
  return Response.json({ version: "v1", payload: { Receipt: value } });
}

/** Check the frozen payload and same-origin write options sent by the reader.
 * @param id - Expected stable capture identifier.
 * @param first - HTTP options from the first delivery.
 */
function expectFrozenDelivery(id: string, first?: RequestInit) {
  expect(fetcher.mock.calls[1]).toEqual([
    "/v1/captures",
    expect.objectContaining({
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": "synthetic",
      },
    }),
  ]);
  const frozen = envelope(first);
  expect(Object.keys(frozen)).toEqual(["epoch", "frame", "data"]);
  expect(frozen.epoch).toBe(identity.epoch);
  expect(
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      Uint8Array.from(atob(frozen.data), (letter) => letter.charCodeAt(0)),
    ),
  ).toBe(article.text);
  const begin = (JSON.parse(frozen.frame) as Begin).payload.Capture.Begin;
  expect(begin).toMatchObject({
    capture: id,
    destination: { Connected: destination },
    observed_url: article.url,
    title: article.title,
    kind: "PlainText",
    payload: {
      mime: "text/plain",
      status: "Required",
      length: new TextEncoder().encode(article.text).length,
    },
    attachments: [],
    selections: [],
  });
}

it("reopens and retries the same UTF-8 snapshot after a lost acknowledgment", async () => {
  const pending = await stageConnectedCapture(db, view, article);
  expect(pending.id).toMatch(/^capture:/u);
  expect(pending).toEqual({ ...article, id: pending.id });
  expect(fetcher).not.toHaveBeenCalled();
  db.close();
  db = await openStore(dbName, () => {});
  expect(await readPendingCapture(db, view)).toEqual(pending);
  fetcher.mockResolvedValueOnce(Response.json(identity));
  fetcher.mockImplementationOnce(() => Promise.reject(Error("reply lost")));
  await expect(sendConnectedCapture(db, view, pending.id)).rejects.toThrow(
    "reply lost",
  );
  const first = fetcher.mock.calls[1]?.[1];
  expectFrozenDelivery(pending.id, first);
  db.close();
  db = await openStore(dbName, () => {});
  fetcher.mockResolvedValueOnce(Response.json(identity));
  fetcher.mockImplementationOnce(async (_, input) =>
    reply(await receipt(input)),
  );
  expect(await sendConnectedCapture(db, view, pending.id)).toBe(item);
  expect(fetcher.mock.calls[3]?.[1]?.body).toBe(first?.body);
  expect(await readPendingCapture(db, view)).toBeUndefined();
  fetcher.mockResolvedValueOnce(Response.json(identity));
  expect(await sendConnectedCapture(db, view, pending.id)).toBe(item);
  expect(fetcher).toHaveBeenCalledTimes(5);
});

it("keeps one pending capture per exact destination epoch independent of the login device", async () => {
  const staged = await stageConnectedCapture(db, view, {
    text: "content",
    title: "",
  });
  expect(staged).toMatchObject({ text: "content", title: "" });
  expect(staged).not.toHaveProperty("url");
  await expect(stageConnectedCapture(db, view, article)).rejects.toThrow(
    "existing pending",
  );
  for (const field of ["server", "account", "library", "epoch"] as const) {
    const foreign = {
      ...view,
      identity: { ...identity, [field]: identity[field].replace(uuid, other) },
    };
    expect(await readPendingCapture(db, foreign)).toBeUndefined();
    await expect(
      discardConnectedCapture(db, foreign, staged.id),
    ).rejects.toThrow("changed");
    expect((await stageConnectedCapture(db, foreign, article)).id).not.toBe(
      staged.id,
    );
  }
  const anotherDevice = {
    ...view,
    identity: { ...identity, device: "device:" + other },
  };
  expect(await readPendingCapture(db, anotherDevice)).toEqual(staged);
  await expect(
    discardConnectedCapture(db, view, "capture:" + other),
  ).rejects.toThrow("changed");
  expect(await readPendingCapture(db, view)).toEqual(staged);
  await discardConnectedCapture(db, anotherDevice, staged.id);
  expect(await readPendingCapture(db, view)).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});

it("validates raw bytes, stored item JSON, scalar title bounds and optional HTTP source metadata", async () => {
  const invalid = [
    { ...article, text: " \t\n" },
    { ...article, text: "\ud800" },
    { ...article, title: "\ud800" },
    { ...article, text: "é".repeat(131_073) },
    { ...article, text: "\u0000".repeat(50_000) },
    { ...article, title: "🚀".repeat(1025) },
    { ...article, url: "https://user:pass@example.test" },
    { ...article, url: "http://user@example.test" },
    { ...article, url: "file:///tmp/example" },
    { ...article, url: "nonsense" },
    { ...article, url: "https://example.test/" + "x".repeat(8192) },
  ];
  for (const draft of invalid)
    await expect(stageConnectedCapture(db, view, draft)).rejects.toBeDefined();
  expect(await readPendingCapture(db, view)).toBeUndefined();
  const longest = {
    title: "🚀".repeat(1024),
    text: "α".repeat(120_000),
    url: " http://example.test ",
  };
  const pending = await stageConnectedCapture(db, view, longest);
  expect(pending.id).toMatch(/^capture:/u);
  expect(pending).toEqual({
    ...longest,
    url: "http://example.test/",
    id: pending.id,
  });
  expect(await readPendingCapture(db, view)).toEqual(pending);
});

it("rechecks all identity fields and requires the live login device's grant", async () => {
  const pending = await stageConnectedCapture(db, view, article);
  for (const field of [
    "server",
    "account",
    "library",
    "epoch",
    "device",
  ] as const) {
    fetcher.mockResolvedValueOnce(
      Response.json({
        ...identity,
        [field]: identity[field].replace(uuid, other),
      }),
    );
    await expect(
      sendConnectedCapture(db, view, pending.id),
    ).rejects.toBeInstanceOf(SessionRejected);
  }
  fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(sendConnectedCapture(db, view, pending.id)).rejects.toThrow(
    "verify",
  );
  fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(
    sendConnectedCapture(db, view, pending.id),
  ).rejects.toBeInstanceOf(SessionRejected);
  localGrant = JSON.stringify({ device: "device:" + other, csrf: "synthetic" });
  fetcher.mockResolvedValueOnce(Response.json(identity));
  await expect(sendConnectedCapture(db, view, pending.id)).rejects.toThrow(
    "Sign in again",
  );
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual(
    Array(8).fill("/v1/session"),
  );
  expect(await readPendingCapture(db, view)).toEqual(pending);
});

it("retains the draft after rejected, missing, malformed or mismatched receipt frames", async () => {
  const pending = await stageConnectedCapture(db, view, article);
  for (const status of [201, 401, 403, 409, 500]) {
    fetcher.mockResolvedValueOnce(Response.json(identity));
    fetcher.mockResolvedValueOnce(new Response(null, { status }));
    await expect(
      sendConnectedCapture(db, view, pending.id),
    ).rejects.toBeDefined();
  }
  const bodies = [
    new Response(null),
    new Response("{"),
    new Response("x".repeat(1_048_577)),
  ];
  for (const response of bodies) {
    fetcher.mockResolvedValueOnce(Response.json(identity));
    fetcher.mockResolvedValueOnce(response);
    await expect(
      sendConnectedCapture(db, view, pending.id),
    ).rejects.toBeDefined();
  }
  const changes = [
    { capture: "capture:" + other },
    { payload_hash: "0".repeat(64) },
    { item: "invalid" },
    {
      destination: {
        Connected: { ...destination, library: "library:" + other },
      },
    },
  ];
  for (const change of changes) {
    fetcher.mockResolvedValueOnce(Response.json(identity));
    fetcher.mockImplementationOnce(async (_, input) =>
      reply({ ...(await receipt(input)), ...change }),
    );
    await expect(
      sendConnectedCapture(db, view, pending.id),
    ).rejects.toBeDefined();
  }
  expect(await readPendingCapture(db, view)).toEqual(pending);
  fetcher.mockResolvedValueOnce(Response.json(identity));
  fetcher.mockImplementationOnce(async (_, input) =>
    reply(await receipt(input)),
  );
  expect(await sendConnectedCapture(db, view, pending.id)).toBe(item);
});
