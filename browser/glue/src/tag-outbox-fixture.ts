import "fake-indexeddb/auto";
import { afterEach, beforeEach, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore, selectReplica } from "./web";
import { binding, change, publish } from "./resource-page-fixture";
import {
  bytes,
  first as item,
  inbox,
  uuid,
  another,
} from "./archive-group-fixture";
import { listResourceSnapshot } from "./resources";
import { createReplicaFolder } from "./account-actions";
import {
  confirmTag,
  readPendingTag,
  stageTag,
  type TagCommand,
  type PendingTag,
} from "./tag-outbox";
import * as storage from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const tag = "tag:" + uuid;
const membership = "membership:" + uuid;
const later = "membership:" + another;
const create = { command: "CreateTag", tag } as const;
const add = { command: "AddTag", item, tag, membership } as const;
const remove = {
  command: "RemoveTag",
  item,
  tag,
  observed: [membership],
} as const;
const scope = ["library", binding.local];
const marker = "pending-tag";
const guard = () => {};
const displayed = inbox(item);
let db: IDBDatabase;
const read = () => readPendingTag(db, binding, guard);
const stage = (command: TagCommand = create) =>
  stageTag(db, binding, {
    command,
    guard,
    ...(command.command === "CreateTag" ? {} : { displayed }),
  });
const snapshot = () => listResourceSnapshot(db, binding);
const outbox = (op: string) => "outbox/" + op;
const receipt = (op: string) => "receipt/" + op;
const row = (key: string) => storage.readRow(db, scope, key);
const createPosition = 2;
const capture = async () =>
  publish(db, "created", [await change(createPosition, create)]);

beforeEach(async () => {
  db = await storage.openStore(crypto.randomUUID(), guard);
  await storage.commitRows(db, scope, {
    expected: 0,
    rows: [["binding", JSON.stringify(binding)]],
  });
  await publish(db, "article", [
    {
      position: 1,
      action: "put",
      kind: "items",
      generation: 1,
      id: item,
      body: { id: item, text: "test" },
    },
    await change(1, { command: "Add", item }),
  ]);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

/** Decode the frozen V2 POST for fixture assertions.
 * @param pending - Recovered original request.
 * @returns Wrapped mutation and article generation witnesses.
 */
function envelope(pending: PendingTag) {
  const { frame, generations } = JSON.parse(
    new TextDecoder().decode(pending.bytes),
  ) as { frame: string; generations: Record<string, number> };
  const { payload } = JSON.parse(frame) as {
    payload: { Mutation: { command: TagCommand; payload_hash: string } };
  };
  return { ...payload.Mutation, generations };
}
const reply = (pending: PendingTag, result: unknown = "Accepted") =>
  bytes({
    operation: pending.operation,
    payload_hash: envelope(pending).payload_hash,
    result,
  });
const confirm = (pending: PendingTag, replyBytes = reply(pending)) =>
  confirmTag(db, binding, { operation: pending.operation, guard, replyBytes });

const queueFolder = async () =>
  createReplicaFolder(
    db,
    await selectReplica(
      db,
      { local: binding.local, destination: binding.remote },
      "",
    ),
  );

/** Reopen the synthetic database through a fresh connection. */
async function reopen() {
  const name = db.name;
  db.close();
  db = await storage.openStore(name, guard);
}

export {
  db,
  tag,
  create,
  add,
  remove,
  displayed,
  guard,
  marker,
  scope,
  stage,
  confirm,
  reply,
  read,
  row,
  snapshot,
  outbox,
  receipt,
  capture,
  envelope,
  membership,
  later,
  queueFolder,
  reopen,
};

/** Provide a cookie session and capture only explicit V2 mutation POSTs.
 * @returns Independent mounted selection, server replies and request history.
 */
export function tagService() {
  const live = {
    ...binding.remote,
    device: binding.device,
    epoch: binding.epoch,
  };
  const controller = new AbortController();
  const selected = {
    binding: structuredClone(binding),
    identity: { ...live },
    signal: controller.signal,
    check: guard,
  };
  const session = vi.fn(() => Promise.resolve(Response.json(live)));
  const post = vi.fn<typeof fetch>();
  post.mockRejectedValue(Error("Unexpected POST"));
  const fetcher = vi.fn<typeof fetch>((path, init) => {
    if (path === "/v1/session") return session();
    if (path === "/v2/mutations" && init?.method === "POST")
      return post(path, init);
    throw Error("Unexpected request");
  });
  const grant = { device: live.device, csrf: "synthetic-token" };
  vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(grant) });
  vi.stubGlobal("fetch", fetcher);
  return { selected, session, post, controller, live, grant, fetcher };
}
