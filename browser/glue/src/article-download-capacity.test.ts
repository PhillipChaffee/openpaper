import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { downloadArticles } from "./article-download";
import { binding, change, publish } from "./resource-page-fixture";
import * as resources from "./resources";
import { openStore } from "./storage";
import { initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });
const identity = {
  ...binding.remote,
  epoch: binding.epoch,
  device: binding.device,
};
const request = { identity, binding, check: () => {} };
const itemId = (index: number) =>
  "item:550e8400-e29b-41d4-a716-" + String(index).padStart(12, "0");

const plaintext = "Offline plaintext";

/** Construct one immutable capture and its matching typed Add.
 * @param index - Article and operation ordinal.
 * @param text - Body retained in the verified checkpoint.
 * @returns Consecutive Put and Add events.
 */
async function capture(index: number, text = plaintext) {
  const id = itemId(index);
  return [
    {
      position: 2 * index - 1,
      action: "put",
      kind: "items",
      generation: 1,
      id,
      body: { id, text },
    },
    await change(index, { command: "Add", item: id }, 2 * index),
  ];
}

/** Save confirmed articles in two valid resource pages.
 * @param db - Synthetic reader store.
 * @param count - Number of articles in the completed snapshot.
 */
async function fillLibrary(db: IDBDatabase, count = 256) {
  const articles = (
    await Promise.all(Array.from({ length: count }, (_, i) => capture(i + 1)))
  ).flat();
  await publish(db, "256", articles.slice(0, 256));
  await publish(db, String(articles.length), articles.slice(256));
}

type Event = { position: number; [key: string]: unknown };

/** Serve a synthetic snapshot according to its requested bounds.
 * @param events - Remaining ordered resource events.
 * @param start - Position of the existing checkpoint.
 * @param size - Optional response count for a smaller service page.
 * @returns Each poll sent to the feed.
 */
function serve(
  events: Event[],
  start: number,
  size?: (count: number, offset: number) => number,
) {
  const polls: { limit: number; bounded_limit: number; cursor: string }[] = [];
  vi.stubGlobal("localStorage", {
    getItem: () =>
      JSON.stringify({ device: identity.device, csrf: "local-grant" }),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((path, init) => {
      if (path === "/v1/session")
        return Promise.resolve(Response.json(identity));
      const poll = JSON.parse(
        new TextDecoder().decode(init?.body as Uint8Array),
      ) as (typeof polls)[number];
      polls.push(poll);
      const offset = Number(poll.cursor);
      const batch = events.slice(
        offset - start,
        offset -
          start +
          (size?.(poll.bounded_limit, offset) ?? poll.bounded_limit),
      );
      return Promise.resolve(
        Response.json({
          version: 2,
          destination: binding.remote,
          epoch: binding.epoch,
          stream: "lifecycle-stream",
          start: offset,
          high_water: start + events.length,
          events: batch,
          cursor: String(offset + batch.length),
        }),
      );
    }),
  );
  return polls;
}

afterEach(() => vi.unstubAllGlobals());

it("keeps the 256th article readable after the next capture exceeds capacity", async () => {
  const name = "last-offline-article";
  let db = await openStore(name, () => {});
  try {
    const events = (
      await Promise.all(Array.from({ length: 257 }, (_, i) => capture(i + 1)))
    ).flat();
    await publish(db, "256", events.slice(0, 256));
    await publish(db, "510", events.slice(256, 510));
    expect((await resources.readResources(db, binding)).items).toHaveLength(
      255,
    );
    const polls = serve(events.slice(510), 510);
    await expect(downloadArticles(db, request)).rejects.toBeDefined();
    db.close();
    db = await openStore(name, () => {});
    expect(
      await resources.readResources(db, binding, itemId(256)),
    ).toMatchObject({
      text: plaintext,
      position: 512,
      cursor: "512",
    });
    expect(
      (await resources.readResources(db, binding, itemId(257))).text,
    ).toBeUndefined();
    expect(polls.every((poll) => poll.limit === 2)).toBe(true);
    const badAdd = await change(
      257,
      { command: "Add", item: itemId(257) },
      514,
    );
    badAdd.record.outcome.payload_hash = "0".repeat(64);
    const malformed = serve([...events.slice(512, 513), badAdd], 512);
    await expect(downloadArticles(db, request)).rejects.toBeDefined();
    expect(malformed).toHaveLength(1);
    const legacy = serve(events.slice(512), 512, () => 2);
    await expect(downloadArticles(db, request)).rejects.toThrow(
      "Resource article slots full",
    );
    expect(
      legacy.map(({ limit, bounded_limit }) => [limit, bounded_limit]),
    ).toEqual([
      [2, 64],
      [2, 1],
    ]);
  } finally {
    db.close();
  }
});

it("keeps a fitting capture before an oversized checkpoint and resumes from its verified cursor", async () => {
  const db = await openStore("last-offline-bytes", () => {});
  try {
    const body = "x".repeat(250_000);
    for (let first = 1; first <= 16; first += 4) {
      const page = (
        await Promise.all(
          Array.from({ length: 4 }, (_, i) => capture(first + i, body)),
        )
      ).flat();
      await publish(db, String(2 * (first + 3)), page);
    }
    const events = [...(await capture(17)), ...(await capture(18, body))];
    const malformedAdd = await change(
      18,
      { command: "Add", item: itemId(18) },
      36,
    );
    malformedAdd.record.outcome.payload_hash = "0".repeat(64);
    const rejected = serve([...events.slice(0, 3), malformedAdd], 32);
    await expect(downloadArticles(db, request)).rejects.toBeDefined();
    expect(rejected).toHaveLength(1);
    const polls = serve(events, 32);
    await expect(downloadArticles(db, request)).rejects.toThrow(
      "Resource checkpoint full",
    );
    expect(polls.at(-1)).toMatchObject({ cursor: "34", bounded_limit: 1 });
    expect(
      await resources.readResources(db, binding, itemId(17)),
    ).toMatchObject({
      text: plaintext,
      cursor: "34",
    });
    expect(
      (await resources.readResources(db, binding, itemId(18))).text,
    ).toBeUndefined();
    expect(polls.every((poll) => poll.limit === 2)).toBe(true);
  } finally {
    db.close();
  }
});

it("downloads 129 edits in three requests with one article slot free", async () => {
  const db = await openStore("nearly-full-library-edits", () => {});
  try {
    await fillLibrary(db, 255);
    const edits = await Promise.all(
      Array.from({ length: 129 }, (_, i) =>
        change(
          256 + i,
          {
            command: "SetLifecycle",
            items: [itemId(i + 1)],
            lifecycle: "Archived",
          },
          511 + i,
        ),
      ),
    );
    const polls = serve(edits, 510);
    expect(await downloadArticles(db, request)).toBe(true);
    expect(polls.map(({ cursor }) => cursor)).toEqual(["510", "574", "638"]);
    const snapshot = await resources.listResourceSnapshot(db, binding);
    expect(
      snapshot.summaries.filter(({ lifecycle }) => lifecycle === "Archived"),
    ).toHaveLength(129);
  } finally {
    db.close();
  }
});

it("counts capacity retries against the gesture budget and keeps edits in a full library", async () => {
  const db = await openStore("full-library-edit-budget", () => {});
  try {
    await fillLibrary(db);
    const edits = await Promise.all(
      Array.from({ length: 64 }, (_, i) =>
        change(
          257 + i,
          {
            command: "SetLifecycle",
            items: [itemId(i + 1)],
            lifecycle: "Archived",
          },
          513 + i,
        ),
      ),
    );
    const put = { ...(await capture(257))[0], position: 577 };
    const add = await change(321, { command: "Add", item: itemId(257) }, 578);
    const events = [...edits, put, add];
    const polls = serve(events, 512, (count, offset) =>
      offset < 574 ? 1 : count,
    );
    expect(await downloadArticles(db, request)).toBe(false);
    expect(polls).toHaveLength(64);
    expect(polls.at(-1)).toMatchObject({ cursor: "574", bounded_limit: 2 });
    expect((await resources.readResources(db, binding)).position).toBe(576);
    await expect(downloadArticles(db, request)).rejects.toThrow(
      "Resource article slots full",
    );
    expect(await resources.readResources(db, binding)).toMatchObject({
      position: 576,
      typedPosition: 320,
    });
    expect(polls[0]?.bounded_limit).toBe(64);
  } finally {
    db.close();
  }
});

it("stops a capacity retry before fetching when another tab publishes a newer checkpoint", async () => {
  const db = await openStore("capacity-checkpoint-race", () => {});
  try {
    await fillLibrary(db);
    const edit = await change(
      257,
      { command: "SetLifecycle", items: [itemId(1)], lifecycle: "Archived" },
      513,
    );
    const put = { ...(await capture(257))[0], position: 514 };
    const add = await change(258, { command: "Add", item: itemId(257) }, 515);
    const polls = serve([edit, put, add], 512);
    const prepare = resources.prepareResourcePoll;
    vi.spyOn(resources, "prepareResourcePoll")
      .mockImplementationOnce(prepare)
      .mockImplementationOnce(async (store, selection) => {
        await publish(store, "513", [edit]);
        return prepare(store, selection);
      });
    await expect(downloadArticles(db, request)).rejects.toThrow(
      "V2 checkpoint changed",
    );
    expect(polls).toHaveLength(1);
    expect((await resources.readResources(db, binding)).position).toBe(513);
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});
