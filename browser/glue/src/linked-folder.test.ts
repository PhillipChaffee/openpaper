import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  discardConnectedCapture,
  readPendingCapture,
  receiveLinkedCapture,
  sendLinkedCapture,
  stageConnectedCapture,
  type ConnectedArticle,
  type LinkedCaptureView,
} from "./connected-capture";
import { commitRows, openStore, readCheckpoint, readRow } from "./storage";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  endpoint,
  identity,
  item,
  linked,
  reader,
  responses,
  scope,
  session,
  source,
  url,
  type Envelope,
} from "./linked-archive-test-fixture";

import {
  folder,
  other,
  title,
  receipt,
  folderService,
} from "./linked-folder-test-fixture";

await initializeStore({ module_or_path: browserStoreBinary() });
const fetcher = vi.fn<typeof fetch>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();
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

/** Stage a folder and capture the exact request without committing a reply.
 * @returns Original draft and immutable request string.
 */
async function paused() {
  const draft = await stageConnectedCapture(db, linked, source, folder, title);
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

it("retains only the original local label and replays the exact folder and bytes after losing a confirmation", async () => {
  const draft = await stageConnectedCapture(db, linked, source, folder, title);
  expect(draft).toEqual({
    ...source,
    url,
    id: draft.id,
    filing: folder,
    folderTitle: title,
    beginHash: draft.beginHash,
  });
  expect(draft.beginHash).toMatch(/^[0-9a-f]{64}$/u);
  fetcher.mockImplementation(folderService);
  const deliver = vi.fn((body: string) => receiveLinkedCapture(reader, body));
  await expect(
    sendLinkedCapture(db, linked, {
      ...draft,
      deliver: async (body) => {
        await deliver(body);
        throw Error("lost reply");
      },
    }),
  ).rejects.toThrow("lost reply");
  const name = db.name;
  db.close();
  db = await openStore(name, () => {});
  expect(await readPendingCapture(db, linked)).toEqual(draft);
  expect(await sendLinkedCapture(db, linked, { ...draft, deliver })).toBe(item);
  const body = deliver.mock.calls[0]?.[0] ?? "";
  const { epoch, frame, data } = JSON.parse(body) as Envelope;
  expect(body).toBe(
    JSON.stringify({ epoch, frame, data, filing: "folder", folder }),
  );
  expect(frame).not.toContain(folder);
  expect(body).not.toContain(title);
  expect(body).not.toContain("private");
  expect(deliver.mock.calls).toEqual([[body], [body]]);
  const paths = fetcher.mock.calls.map(([path]) => path);
  expect(paths).toEqual([session, endpoint, session, endpoint]);
  expect(fetcher.mock.calls[3]?.[1]).toMatchObject({
    body,
    method: "POST",
    credentials: "same-origin",
    headers: {
      "X-CSRF-Token": "synthetic",
      "Openpaper-Version": "1",
      "Openpaper-Schema": "1",
    },
  });
  expect(await deliver.mock.results[1]?.value).toEqual(await receipt(body));
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  expect(JSON.stringify(await readRow(db, scope, "saved"))).not.toContain(
    title,
  );
  expect(await sendLinkedCapture(db, linked, { ...draft, deliver })).toBe(item);
  await expect(
    sendLinkedCapture(db, linked, { ...draft, filing: other, deliver }),
  ).rejects.toThrow("changed");
  expect(deliver).toHaveBeenCalledTimes(2);
});

it("requires canonical folder IDs and exact local display titles only on linked snapshots", async () => {
  const invalid = [
    "",
    "folder:",
    folder.toUpperCase(),
    folder + "\n",
    "folder:00000000-0000-0000-0000-000000000000",
    "folder:ffffffff-ffff-ffff-ffff-ffffffffffff",
    "archive",
    undefined,
    null,
    {},
  ];
  for (const target of invalid)
    await expect(
      stageConnectedCapture(db, linked, source, target as typeof folder, title),
    ).rejects.toBeDefined();
  for (const label of [
    "",
    "  ",
    "a\tb",
    "\u0085",
    "\ud800",
    "é".repeat(257),
    undefined,
    42,
  ])
    await expect(
      stageConnectedCapture(db, linked, source, folder, label as string),
    ).rejects.toBeDefined();
  await expect(
    stageConnectedCapture(
      db,
      reader as LinkedCaptureView,
      source,
      folder,
      title,
    ),
  ).rejects.toBeDefined();
  const input = { ...source, filing: folder, folderTitle: title };
  const form: ConnectedArticle = input;
  const manual = await stageConnectedCapture(db, reader, form);
  expect(manual).not.toHaveProperty("filing");
  expect(manual).not.toHaveProperty("folderTitle");
  const max = "é".repeat(256);
  expect(
    await stageConnectedCapture(db, linked, input, folder, max),
  ).toMatchObject({ filing: folder, folderTitle: max });
});

it("refuses to retarget a retry or discard a different selection in the same slot", async () => {
  const { draft } = await paused();
  const deliver = vi.fn(receipt);
  for (const filing of [other, "archive"] as const) {
    await expect(
      sendLinkedCapture(db, linked, { ...draft, filing, deliver }),
    ).rejects.toThrow("changed");
    await expect(
      discardConnectedCapture(db, linked, draft.id, filing, draft.beginHash),
    ).rejects.toThrow("changed");
  }
  await expect(
    sendLinkedCapture(db, linked, { id: draft.id, deliver }),
  ).rejects.toThrow("changed");
  await expect(discardConnectedCapture(db, linked, draft.id)).rejects.toThrow(
    "changed",
  );
  await expect(
    stageConnectedCapture(db, linked, source, other, title),
  ).rejects.toThrow("Retry");
  expect(await readPendingCapture(db, linked)).toEqual(draft);
  await discardConnectedCapture(db, linked, draft.id, folder, draft.beginHash);
  const old = await stageConnectedCapture(db, linked, source, "archive");
  await expect(
    sendLinkedCapture(db, linked, {
      ...old,
      filing: folder,
      beginHash: draft.beginHash,
      deliver,
    }),
  ).rejects.toThrow("changed");
  expect(await readPendingCapture(db, linked)).toEqual(old);
  expect(deliver).not.toHaveBeenCalled();
});

it("rejects noncanonical or mismatched folder fields before selecting the service", async () => {
  const { body } = await paused();
  const { epoch, frame, data } = JSON.parse(body) as Envelope;
  const request = { epoch, frame, data, filing: "folder" };
  for (const malformed of [
    request,
    { ...request, folder: null },
    { ...request, folder: folder.toUpperCase() },
    { ...request, folder: folder + "\n" },
    { ...request, folder, filing: "archive" },
    { ...request, folder, filing: undefined },
    { ...request, folder, folderTitle: title },
    { folder, ...request },
  ])
    await expect(
      receiveLinkedCapture(reader, JSON.stringify(malformed)),
    ).rejects.toBeDefined();
  expect(fetcher).not.toHaveBeenCalled();
});

it("rejects another folder, Archive, Inbox and malformed receipts at both ends", async () => {
  const { body, draft } = await paused();
  const { archive, plain } = await responses(body);
  const good = decoder.decode(await receipt(body));
  for (const invalid of [
    archive,
    plain,
    await receipt(body, other),
    encoder.encode(good.replace(draft.id, "capture:" + crypto.randomUUID())),
    encoder.encode(
      good.replace('"receipt"', '"folder":"' + folder + '","receipt"'),
    ),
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

it("keeps the folder pending if V2 is unsupported without any fallback", async () => {
  const { draft } = await paused();
  fetcher
    .mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(
    sendLinkedCapture(db, linked, {
      ...draft,
      deliver: (body) => receiveLinkedCapture(reader, body),
    }),
  ).rejects.toThrow("404");
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([session, endpoint]);
  expect(await readPendingCapture(db, linked)).toEqual(draft);
});

it("rejects mixed or damaged local folder rows without exposing an ordinary snapshot", async () => {
  const { draft } = await paused();
  const row = (await readRow(db, scope, "pending")) as object;
  expect(row).not.toHaveProperty("begin");
  expect(row).not.toHaveProperty("bytes");
  const deliver = vi.fn(receipt);
  for (const change of [
    { filing: other },
    { filing: "archive" },
    { folderTitle: "different" },
    { folderTitle: "" },
    { folderTitle: undefined },
    { filing: undefined },
    { extra: true },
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
