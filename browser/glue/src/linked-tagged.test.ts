import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { LinkedReplyTimeout } from "./connected-delivery";
import {
  readPendingCapture,
  sendLinkedCapture,
  stageConnectedCapture,
} from "./connected-capture";
import { openStore, readRow } from "./storage";
import {
  endpoint,
  identity,
  item,
  linked,
  responses,
  scope,
  session,
  source,
  url,
  type Envelope,
} from "./linked-archive-test-fixture";
import {
  first,
  last,
  filing,
  other,
  stage,
  receive,
  taggedReceipt,
  tagTitles,
} from "./linked-tagged-test-fixture";
import { folder, receipt as folderReceipt } from "./linked-folder-test-fixture";
await initializeStore({ module_or_path: browserStoreBinary() });
const fetcher = vi.fn<typeof fetch>();
const encoder = new TextEncoder();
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

it("snapshots inputs before awaiting, excludes unrelated data", async () => {
  const labels = [...tagTitles];
  const article = { ...source, ignored: "unrelated input" };
  const staging = stageConnectedCapture(db, linked, article, filing, labels);
  labels.reverse();
  article.text = "replacement";
  const draft = await staging;
  expect(draft).toEqual({
    ...source,
    url,
    filing,
    tagTitles,
    id: draft.id,
    beginHash: draft.beginHash,
  });
  expect(draft.beginHash).toMatch(/^[a-f0-9]{64}$/u);
});

it("retries a lost tagged delivery byte for byte after reopening and revalidates the saved receipt", async () => {
  const draft = await stage(db);
  fetcher.mockImplementation(async (path, options) => {
    if (path === session) return Response.json(identity);
    if (path !== endpoint || typeof options?.body !== "string")
      throw Error("Unexpected request");
    return new Response(await taggedReceipt(options.body));
  });
  const deliver = vi.fn(receive);
  await expect(
    sendLinkedCapture(db, linked, {
      ...draft,
      deliver: async (body) => {
        await deliver(body);
        throw new LinkedReplyTimeout("lost reply");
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
    JSON.stringify({
      epoch,
      frame,
      data,
      filing: "inbox",
      tags: [first, last],
    }),
  );
  expect(deliver.mock.calls).toEqual([[body], [body]]);
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
    session,
    endpoint,
    session,
    endpoint,
  ]);
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  const saved = await readRow(db, scope, "saved");
  expect(saved).toEqual({
    filing,
    tagged: {
      begin: encoder.encode(frame),
      receipt: await taggedReceipt(body),
    },
  });
  expect(await sendLinkedCapture(db, linked, { ...draft, deliver })).toBe(item);
  await expect(
    sendLinkedCapture(db, linked, { ...draft, filing: other, deliver }),
  ).rejects.toThrow("changed");
  await expect(
    sendLinkedCapture(db, linked, { ...draft, beginHash: "wrong", deliver }),
  ).rejects.toThrow("changed");
  expect(deliver).toHaveBeenCalledTimes(2);
});

it("revalidates wire shape and each acknowledgement at both ends and retains unsupported saves", async () => {
  const draft = await stage(db);
  const paused = vi
    .fn<(body: string) => Promise<Uint8Array>>()
    .mockRejectedValue(Error("paused"));
  await expect(
    sendLinkedCapture(db, linked, { ...draft, deliver: paused }),
  ).rejects.toThrow("paused");
  const body = paused.mock.calls[0]?.[0] ?? "";
  const request = JSON.parse(body) as Envelope;
  for (const change of [
    { tags: [] },
    { tags: [last, first] },
    { tags: [first, first] },
    { tags: undefined },
    { tags: [first + "\n"] },
    { filing: "folder", folder },
    { filing: "archive" },
    { filing: undefined },
    { tagTitles },
    { folder },
    { extra: 0 },
  ]) {
    await expect(
      receive(JSON.stringify({ ...request, ...change })),
    ).rejects.toBeDefined();
  }
  expect(fetcher).not.toHaveBeenCalled();
  const { archive, plain } = await responses(body);
  for (const invalid of [
    archive,
    plain,
    await folderReceipt(body),
    await taggedReceipt(body, [first]),
    await taggedReceipt(body, [last, first]),
    await taggedReceipt(body.replace(source.title, "replacement")),
  ]) {
    fetcher
      .mockResolvedValueOnce(Response.json(identity))
      .mockResolvedValueOnce(new Response(invalid));
    await expect(receive(body)).rejects.toBeDefined();
    await expect(
      sendLinkedCapture(db, linked, {
        ...draft,
        deliver: () => Promise.resolve(invalid),
      }),
    ).rejects.toBeDefined();
  }
  fetcher
    .mockClear()
    .mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(
    sendLinkedCapture(db, linked, { ...draft, deliver: receive }),
  ).rejects.toThrow("404");
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([session, endpoint]);
  expect(await readPendingCapture(db, linked)).toEqual(draft);
});
