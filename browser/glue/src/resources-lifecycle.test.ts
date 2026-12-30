import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { initializeStore } from "./web";
import {
  applyResourcePage,
  listResourceSummaries,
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
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

/** Construct a confirmed outcome with the canonical command hash used by the verifier.
 * @param position - Typed change position in the selected stream.
 * @param lifecycle - Requested confirmed collection.
 * @returns A synthetic accepted resource event.
 */
async function change(position: number, lifecycle: "Inbox" | "Archived") {
  const effect = { command: "SetLifecycle", items: [item], lifecycle };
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
  const inbox = {
    id: item,
    title,
    url: null,
    lifecycle: "Inbox",
    generation: 1,
  };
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
    await publish(db, "archive", [await change(2, "Archived")]);
    db.close();
    db = await openStore("resource-lifecycle", () => {});
    const archived = { ...inbox, lifecycle: "Archived" };
    expect(await listResourceSummaries(db, binding)).toEqual([archived]);
    expect(await searchResources(db, binding, "offline")).toEqual({
      matches: [item],
      summaries: [archived],
    });
    expect((await readResources(db, binding, item)).text).toBe(text);
    await publish(db, "restored", [await change(3, "Inbox")]);
    expect(await listResourceSummaries(db, binding)).toEqual([inbox]);
    expect(await searchResources(db, binding, "offline")).toEqual({
      matches: [item],
      summaries: [inbox],
    });
    expect((await readResources(db, binding, item)).text).toBe(text);
  } finally {
    db.close();
  }
});
