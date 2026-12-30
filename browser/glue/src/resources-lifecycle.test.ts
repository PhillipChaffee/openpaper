import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { initializeStore } from "./web";
import {
  applyResourcePage,
  listResourceSummaries,
  listResourceSnapshot,
  prepareResourcePoll,
  readResources,
  searchResources,
} from "./resources";
import { openStore } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const id = "550e8400-e29b-41d4-a716-446655440000";
const binding = {
  local: "library:" + id,
  remote: {
    server: "server:" + id,
    account: "account:" + id,
    library: "library:" + id,
  },
  device: "device:" + id,
  epoch: "incarnation:" + id,
  incarnation: "incarnation:" + id,
  last_sequence: 0,
};
const fixture = new TextDecoder()
  .decode(readFixture("../fixtures/wire/valid.ndjson"))
  .split("\n")
  .find((line) => line.includes('"Changes"'));
if (!fixture) throw Error("Missing change fixture");
const {
  payload: {
    Changes: {
      changes: [add],
    },
  },
} = JSON.parse(fixture) as {
  payload: { Changes: { changes: [{ effect: { item: string } }] } };
};
const item = add.effect.item;
const text = "Verified offline article";
const title = "Offline title";
const inbox = {
  id: item,
  title,
  url: null,
  lifecycle: "Inbox",
  generation: 1,
  folder: null,
  wordCount: 3,
  excerpt: text,
};
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

/** Construct a confirmed outcome with the canonical command hash used by the verifier.
 * @param position - Typed change position in the selected stream.
 * @param effect - Accepted typed library command.
 * @returns A synthetic accepted resource event.
 */
async function change(position: number, effect: object) {
  const digest = await crypto.subtle.digest("SHA-256", encode(effect));
  const payload_hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    position: position + 1,
    action: "typed",
    record: {
      position,
      effect,
      versions: [],
      outcome: {
        operation: `operation:550e8400-e29b-41d4-a716-${String(position).padStart(12, "0")}`,
        payload_hash,
        result: "Accepted",
      },
    },
  };
}

/** Publish one verified resource page via the normal V2 checkpoint entry point.
 * @param db - Synthetic reader's open database.
 * @param cursor - New continuation after the supplied events.
 * @param events - Ordered resource events from one selected stream.
 */
async function publish(
  db: IDBDatabase,
  cursor: string,
  events: { position: number; [key: string]: unknown }[],
) {
  const start = (events[0]?.position ?? 1) - 1;
  const poll = await prepareResourcePoll(db, binding);
  await applyResourcePage(db, {
    ...poll,
    frame: encode({
      version: 2,
      destination: binding.remote,
      epoch: binding.epoch,
      stream: "lifecycle-stream",
      start,
      high_water: start + events.length,
      cursor,
      events,
    }),
  });
}

it("carries verified lifecycle and generation through list and search without losing the body after restore", async () => {
  let db = await openStore("resource-lifecycle", () => {});
  try {
    await publish(db, "ready", [
      {
        position: 1,
        action: "put",
        kind: "items",
        generation: 1,
        id: item,
        body: { id: item, title, text },
      },
      { position: 2, action: "typed", record: add },
    ]);
    expect(await listResourceSummaries(db, binding)).toEqual([inbox]);
    await publish(db, "archive", [
      await change(2, {
        command: "SetLifecycle",
        items: [item],
        lifecycle: "Archived",
      }),
    ]);
    db.close();
    db = await openStore("resource-lifecycle", () => {});
    const archived = { ...inbox, lifecycle: "Archived" };
    expect(await listResourceSummaries(db, binding)).toEqual([archived]);
    expect(await searchResources(db, binding, "offline")).toEqual({
      matches: [item],
      folders: [],
      summaries: [archived],
    });
    expect((await readResources(db, binding, item)).text).toBe(text);
    await publish(db, "restored", [
      await change(3, {
        command: "SetLifecycle",
        items: [item],
        lifecycle: "Inbox",
      }),
    ]);
    expect(await listResourceSummaries(db, binding)).toEqual([inbox]);
    expect(await searchResources(db, binding, "offline")).toEqual({
      matches: [item],
      folders: [],
      summaries: [inbox],
    });
    expect((await readResources(db, binding, item)).text).toBe(text);
  } finally {
    db.close();
  }
});

it("reads confirmed empty folders and current article membership from the same list and search snapshots", async () => {
  const db = await openStore("resource-folders", () => {});
  const folder = "folder:550e8400-e29b-41d4-a716-000000000002";
  const spare = "folder:550e8400-e29b-41d4-a716-000000000001";
  try {
    expect(await listResourceSnapshot(db, binding)).toEqual({
      summaries: [],
      folders: [],
    });
    await publish(db, "ready", [
      {
        position: 1,
        action: "put",
        kind: "items",
        generation: 1,
        id: item,
        body: { id: item, title, text },
      },
      { position: 2, action: "typed", record: add },
      await change(2, { command: "CreateFolder", folder }),
      await change(3, { command: "CreateFolder", folder: spare }),
      await change(4, { command: "Move", items: [item], folder }),
    ]);
    const snapshot = {
      folders: [folder, spare],
      summaries: [{ ...inbox, folder }],
    };
    expect(await listResourceSnapshot(db, binding)).toEqual(snapshot);
    expect(await searchResources(db, binding, "offline")).toEqual({
      ...snapshot,
      matches: [item],
    });
    await publish(db, "root", [
      await change(5, { command: "Move", items: [item], folder: null }),
    ]);
    const atRoot = {
      ...snapshot,
      summaries: snapshot.summaries.map((summary) => ({
        ...summary,
        folder: null,
      })),
    };
    expect(await listResourceSnapshot(db, binding)).toEqual(atRoot);
    expect(await searchResources(db, binding, "missing")).toEqual({
      ...atRoot,
      matches: [],
    });
  } finally {
    db.close();
  }
});

it("returns the same article counts and order from restored lists and subset searches", async () => {
  const name = "resource-word-counts";
  let db = await openStore(name, () => {});
  const other = "item:550e8400-e29b-41d4-a716-000000000002";
  const firstText = "😀 Cafe\u0301, 漢字!";
  const secondText = "… 😀!";
  const summaries = [
    { ...inbox, excerpt: firstText },
    { ...inbox, id: other, wordCount: 0, excerpt: secondText },
  ];
  try {
    await publish(db, "first", [
      {
        position: 1,
        action: "put",
        kind: "items",
        id: item,
        generation: 1,
        body: { id: item, title, text: firstText },
      },
      { position: 2, action: "typed", record: add },
    ]);
    await publish(db, "second", [
      {
        position: 3,
        action: "put",
        kind: "items",
        id: other,
        generation: 1,
        body: { id: other, title, text: secondText },
      },
      { ...(await change(2, { command: "Add", item: other })), position: 4 },
    ]);
    expect(await listResourceSummaries(db, binding)).toEqual(summaries);
    db.close();
    db = await openStore(name, () => {});
    expect(await listResourceSummaries(db, binding)).toEqual(summaries);
    expect(await searchResources(db, binding, "café")).toEqual({
      matches: [item],
      summaries,
      folders: [],
    });
  } finally {
    db.close();
  }
});

it.each([
  { name: "blank", body: "   \n  \t", expected: undefined },
  {
    name: "literal",
    body: `${title}\n<h1>שלום</h1>   世界`,
    expected: "<h1>שלום</h1> 世界",
  },
  { name: "bounded", body: "🇵🇪".repeat(120), expected: `${"🇵🇪".repeat(95)}…` },
])(
  "returns $name excerpt metadata after checkpoint replay",
  async ({ name, body, expected }) => {
    const db = await openStore(`resource-preview-${name}`, () => {});
    try {
      await publish(db, "ready", [
        {
          position: 1,
          action: "put",
          kind: "items",
          generation: 1,
          id: item,
          body: { id: item, title, text: body },
        },
        { position: 2, action: "typed", record: add },
      ]);
      const listed = await listResourceSummaries(db, binding);
      expect(listed[0]?.excerpt).toBe(expected);
      expect(Object.hasOwn(listed[0] ?? {}, "excerpt")).toBe(
        expected !== undefined,
      );
      expect(await searchResources(db, binding, "title")).toEqual({
        matches: [item],
        folders: [],
        summaries: listed,
      });
      expect((await readResources(db, binding, item)).text).toBe(body);
    } finally {
      db.close();
    }
  },
);
