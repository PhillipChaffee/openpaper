import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { binding, change, publish } from "./resource-page-fixture";
import { listResourceSnapshot, searchResources } from "./resources";
import { openStore } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const first = "item:550e8400-e29b-41d4-a716-000000000001";
const second = "item:550e8400-e29b-41d4-a716-000000000002";
const feed = [first, second];
const order = [second, first];
const tag = "tag:550e8400-e29b-41d4-a716-000000000001";
const removed = "membership:550e8400-e29b-41d4-a716-000000000001";
const survivor = "membership:550e8400-e29b-41d4-a716-000000000002";
const put = (position: number, id: string, text: string) => ({
  position,
  action: "put",
  kind: "items",
  generation: 1,
  id,
  body: { id, text },
});

/** Capture two checked articles with distinct searchable bodies.
 * @param db - Isolated synthetic reader store.
 */
async function capture(db: IDBDatabase) {
  await publish(db, "captured", [
    put(1, first, "maple"),
    await change(1, { command: "Add", item: first }),
    put(3, second, "elm"),
    await change(2, { command: "Add", item: second }, 4),
  ]);
}

it("projects a manual order without tags while preserving feed and search order", async () => {
  const db = await openStore("manual-order", () => {});
  try {
    await capture(db);
    const baseline = await listResourceSnapshot(db, binding);
    expect(baseline).not.toHaveProperty("organization");
    expect(baseline.summaries.map(({ id }) => id)).toEqual(feed);
    await publish(db, "reordered", [
      await change(3, { command: "Reorder", items: order }, 5),
    ]);
    const expected = {
      ...baseline,
      organization: { order, tags: [], memberships: [] },
    };
    expect(await listResourceSnapshot(db, binding)).toEqual(expected);
    expect(await searchResources(db, binding, "maple")).toEqual({
      ...expected,
      matches: [first],
    });
  } finally {
    db.close();
  }
});

it("carries empty tags and surviving observed additions through a search with no hits", async () => {
  const db = await openStore("observed-tags", () => {});
  try {
    await capture(db);
    const baseline = await listResourceSnapshot(db, binding);
    await publish(db, "created", [
      await change(3, { command: "CreateTag", tag }, 5),
    ]);
    const empty = { order: feed, tags: [tag], memberships: [] };
    expect(await listResourceSnapshot(db, binding)).toEqual({
      ...baseline,
      organization: empty,
    });
    const add = { command: "AddTag", item: first, tag };
    await publish(db, "added", [
      await change(4, { ...add, membership: removed }, 6),
      await change(5, { ...add, membership: survivor }, 7),
    ]);
    const organization = (observed: string[]) => ({
      ...empty,
      memberships: [{ item: first, tag, observed }],
    });
    expect(await searchResources(db, binding, "oak")).toEqual({
      ...baseline,
      organization: organization([removed, survivor]),
      matches: [],
    });
    await publish(db, "removed", [
      await change(
        6,
        { command: "RemoveTag", item: first, tag, observed: [removed] },
        8,
      ),
    ]);
    const expected = { ...baseline, organization: organization([survivor]) };
    expect(await listResourceSnapshot(db, binding)).toEqual(expected);
    expect(await searchResources(db, binding, "elm")).toEqual({
      ...expected,
      matches: [second],
    });
  } finally {
    db.close();
  }
});
