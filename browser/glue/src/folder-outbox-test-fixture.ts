import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import type { Binding } from "./confirmed";
import { applyResourcePage } from "./web";
/** Download the confirmed resource used by the archive reservation.
 * @param db - Open browser database.
 * @param binding - Synthetic replica scope.
 * @returns Its stable item identifier.
 */
export async function downloadArticle(db: IDBDatabase, binding: Binding) {
  const source = new TextDecoder()
    .decode(readFixture("../fixtures/wire/valid.ndjson"))
    .split("\n")
    .find((line) => line.includes('"Changes"'));
  if (!source) throw Error("Missing changes frame");
  const record = (
    JSON.parse(source) as { payload: { Changes: { changes: unknown[] } } }
  ).payload.Changes.changes[0];
  const item = binding.local.replace("library:", "item:");
  await applyResourcePage(db, {
    binding,
    expectedGeneration: 0,
    expectedCursor: null,
    frame: new TextEncoder().encode(
      JSON.stringify({
        version: 2,
        destination: binding.remote,
        epoch: binding.epoch,
        stream: "test",
        cursor: "cursor",
        start: 0,
        high_water: 2,
        events: [
          {
            position: 1,
            action: "put",
            kind: "items",
            generation: 1,
            id: item,
            body: { id: item, text: "Article" },
          },
          { position: 2, action: "typed", record },
        ],
      }),
    ),
  });
  return item;
}
