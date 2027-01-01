import { SourceDigest } from "../../../target/browser-store/openpaper_browser";
import { downloadArticle } from "./folder-outbox-test-fixture";
import { applyResourcePage } from "./web";
const uuid = "550e8400-e29b-41d4-a716-446655440000";
const another = "550e8400-e29b-41d4-a716-446655440001";
const first = "item:" + uuid;
const second = "item:" + another;
const items = [second, first] as const;
const folder = `folder:${another}` as const;
const binding = {
  local: "library:" + uuid,
  remote: {
    account: "account:" + uuid,
    library: "library:" + uuid,
    server: "server:" + uuid,
  },
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
  incarnation: "incarnation:" + uuid,
  last_sequence: 0,
};
const secondAdd = 2;
const createFolder = 3;
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
/** Construct a typed feed change with its canonical payload hash.
 * @param position - Consumed typed record count.
 * @param effect - Command with wire fields in serialization order.
 * @returns A terminal service-shaped record for a synthetic download.
 */
function record(position: number, effect: Record<string, string>) {
  const digest = new SourceDigest();
  digest.update(bytes(effect));
  return {
    position,
    effect,
    versions: [],
    outcome: {
      operation:
        "operation:" +
        (position === secondAdd ? another : uuid.replace(/0$/u, "2")),
      payload_hash: digest.finish(),
      result: "Accepted",
    },
  };
}

/** Download two confirmed items and their filing destination in consecutive pages.
 * @param db - Synthetic replica initialized with the fixture binding.
 */
async function downloadGroup(db: IDBDatabase) {
  await downloadArticle(db, binding);
  await applyResourcePage(db, {
    binding,
    expectedGeneration: 1,
    expectedCursor: "cursor",
    frame: bytes({
      version: 2,
      stream: "test",
      cursor: "second",
      start: 2,
      high_water: 5,
      destination: binding.remote,
      epoch: binding.epoch,
      events: [
        {
          position: 3,
          action: "put",
          id: second,
          kind: "items",
          generation: 1,
          body: { id: second, text: "Another article" },
        },
        {
          position: 4,
          action: "typed",
          record: record(secondAdd, { command: "Add", item: second }),
        },
        {
          position: 5,
          action: "typed",
          record: record(createFolder, { command: "CreateFolder", folder }),
        },
      ],
    }),
  });
}
export {
  another,
  binding,
  bytes,
  downloadGroup,
  first,
  folder,
  items,
  second,
  uuid,
};
