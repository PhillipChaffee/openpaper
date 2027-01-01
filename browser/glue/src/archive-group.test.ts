import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  another,
  binding,
  bytes,
  downloadGroup,
  first,
  folder,
  inbox,
  items,
  second,
  uuid,
} from "./archive-group-fixture";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { createReplicaFolder } from "./account-actions";
import { deliverArchive, type ArchiveAction } from "./archive-delivery";
import {
  confirmArchive,
  readPendingArchive,
  stageArchive,
  type PendingArchive,
} from "./archive-outbox";
import { readResources } from "./resources";
import * as storage from "./storage";
import { currentSession, csrfFor } from "./session";
import { initializeStore, selectReplica } from "./web";

vi.mock("./session", async (load) => ({
  ...(await load<typeof import("./session")>()),
  currentSession: vi.fn(),
  csrfFor: vi.fn(),
}));
await initializeStore({ module_or_path: browserStoreBinary() });
const scope = ["library", binding.local];
const marker = "pending-archive";
const guard = () => {};
const identity = {
  ...binding.remote,
  epoch: binding.epoch,
  device: binding.device,
};
const session = () => ({
  binding: structuredClone(binding),
  identity: { ...identity },
  check: guard,
});
const fetcher = vi.fn<typeof fetch>();
let db: IDBDatabase;
const read = () => readPendingArchive(db, binding, guard);
const stage = (action: ArchiveAction) =>
  stageArchive(db, binding, { ...action, guard });
const deliver = (action: ArchiveAction) =>
  deliverArchive(db, session(), action);
const displayed = items.map(inbox);
const group = { items, target: "Archived", displayed } as const;
const single = { item: second, target: "Archived" } as const;
const pendingError = "existing library edit";
const changed = "pending article update changed";

beforeEach(async () => {
  db = await storage.openStore(crypto.randomUUID(), guard);
  await storage.commitRows(db, scope, {
    expected: 0,
    rows: [["binding", JSON.stringify(binding)]],
  });
  await downloadGroup(db);
  vi.mocked(currentSession).mockResolvedValue(identity);
  vi.mocked(csrfFor).mockReturnValue("test-grant");
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

/** Inspect the verified request's service envelope for assertions and synthetic receipts.
 * @param pending - Wasm-authored request recovered from IndexedDB.
 * @returns The mutation and its generation witnesses.
 */
function envelope(pending: PendingArchive) {
  const { frame, generations } = JSON.parse(
    new TextDecoder().decode(pending.bytes),
  ) as {
    frame: string;
    generations: Record<string, number>;
  };
  const { payload } = JSON.parse(frame) as {
    payload: { Mutation: { command: unknown; payload_hash: string } };
  };
  return { ...payload.Mutation, generations };
}

const outcome = (pending: PendingArchive, result: unknown) =>
  bytes({
    operation: pending.operation,
    payload_hash: envelope(pending).payload_hash,
    result,
  });
const confirm = (pending: PendingArchive, replyBytes: Uint8Array) =>
  confirmArchive(db, binding, {
    operation: pending.operation,
    guard,
    replyBytes,
  });

it("retains one ordered request through a lost reply, changed selection and a fresh session", async () => {
  const before = await readResources(db, binding);
  expect(before.items).toEqual(expect.arrayContaining(items.slice()));
  const selection = [...items];
  fetcher.mockRejectedValueOnce(Error("lost reply"));
  const sending = deliver({ ...group, items: selection });
  selection.reverse();
  await expect(sending).rejects.toThrow("lost reply");
  const name = db.name;
  db.close();
  db = await storage.openStore(name, guard);
  const pending = await read();
  if (!pending) throw Error("missing group");
  expect(pending).toMatchObject({ items, target: group.target, sequence: 1 });
  expect(envelope(pending)).toMatchObject({
    command: { command: "SetLifecycle", items, lifecycle: group.target },
    generations: { [first]: 1, [second]: 1 },
  });
  expect(await readResources(db, binding)).toEqual(before);
  await expect(deliver(group)).rejects.toThrow(pendingError);
  await expect(deliver(single)).rejects.toThrow(pendingError);
  for (const action of [
    single,
    { ...group, items: selection },
    { ...group, target: "Trashed" as const },
  ])
    await expect(
      deliver({ ...action, retry: pending.operation }),
    ).rejects.toThrow(changed);
  await expect(
    deliver({ ...group, retry: "operation:" + another }),
  ).rejects.toThrow(changed);
  expect(fetcher).toHaveBeenCalledOnce();
  fetcher.mockResolvedValueOnce(new Response(outcome(pending, "Accepted")));
  await expect(deliver({ ...group, retry: pending.operation })).resolves.toBe(
    "Accepted",
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetcher.mock.calls) {
    expect(url).toBe("/v2/mutations");
    expect(init?.body).toEqual(pending.bytes);
  }
  await expect(read()).resolves.toBeUndefined();
  expect(await readResources(db, binding)).toEqual(before);
  expect(
    await storage.readRow(db, scope, "receipt/" + pending.operation),
  ).toBeDefined();
});

it.each([
  { target: folder, result: "NoOp", expected: "NoOp" },
  {
    target: "Root",
    result: { PermanentRejection: "Deleted" },
    expected: "RejectedDeleted",
  },
  {
    target: "Trashed",
    result: { PermanentRejection: "InvalidState" },
    expected: "RejectedInvalidState",
  },
] as const)(
  "settles a verified $target group as $expected",
  async ({ target, result, expected }) => {
    const selection = [...items];
    const staging = stage({ items: selection, target, displayed });
    selection.pop();
    const pending = await staging;
    expect(envelope(pending).command).toEqual(
      target === "Trashed"
        ? { command: "SetLifecycle", items, lifecycle: target }
        : { command: "Move", items, folder: target === "Root" ? null : target },
    );
    const wrong = bytes({
      operation: pending.operation,
      payload_hash: "f".repeat(64),
      result,
    });
    await expect(confirm(pending, wrong)).rejects.toBeDefined();
    await expect(read()).resolves.toEqual(pending);
    await expect(confirm(pending, outcome(pending, result))).resolves.toBe(
      expected,
    );
    const legacy = await stage(single);
    expect(legacy.sequence).toBe(2);
    await expect(
      deliver({ ...group, retry: legacy.operation }),
    ).rejects.toThrow(changed);
    expect(fetcher).not.toHaveBeenCalled();
  },
);

it("refuses ambiguous, incomplete and reordered markers against the original receipt", async () => {
  const pending = await stage(group);
  const header = {
    operation: pending.operation,
    sequence: pending.sequence,
    target: pending.target,
  };
  for (const bad of [
    { ...group, item: first },
    { ...group, item: undefined },
    { items: [] },
    { items: [second] },
    { items: Array<string>(2) },
    { items: [second, 1] },
    { items: [second, second] },
    { items: [first, second] },
    { item: second },
    { items, target: "Trash" },
    { items, sequence: 2 },
  ]) {
    const { generation } = await storage.readCheckpoint(db, scope, []);
    await storage.commitRows(db, scope, {
      expected: generation,
      rows: [[marker, { ...header, ...bad }]],
    });
    await expect(read()).rejects.toBeDefined();
    await expect(
      confirm(pending, outcome(pending, "Accepted")),
    ).rejects.toBeDefined();
    expect(
      await storage.readRow(db, scope, "outbox/" + pending.operation),
    ).toBeDefined();
  }
});

it("refuses malformed choices, missing members, unknown folders, and other replica scopes", async () => {
  for (const choice of [
    { item: first, items },
    { items: [] },
    { items: [first] },
    { items: Array<string>(257).fill(first) },
    { items: Array<string>(2) },
    { items: [first, first] },
    { items: [first, null] },
    { items, target: "illegal" },
    { items, retry: "" },
    { items: [first, "bad"] },
    { items, target: "folder:" },
    { items, retry: "bad" },
    { item: "bad" },
  ])
    await expect(
      deliver({ target: "Inbox", ...choice } as ArchiveAction),
    ).rejects.toThrow();
  expect(currentSession).not.toHaveBeenCalled();
  const reads = vi.spyOn(storage, "readCheckpoint");
  await expect(
    stage({ ...group, items: [first, "bad"] }),
  ).rejects.toBeDefined();
  await expect(stage({ ...single, target: "folder:" })).rejects.toBeDefined();
  expect(reads).not.toHaveBeenCalled();
  const missing = [first, first.replace(/0$/u, "9")];
  await expect(
    stage({ items: missing, target: "Inbox", displayed: missing.map(inbox) }),
  ).rejects.toBeDefined();
  await expect(
    stage({ items, target: `folder:${uuid}`, displayed }),
  ).rejects.toBeDefined();
  const foreign = { ...binding, device: "device:" + another };
  await expect(stageArchive(db, foreign, { ...group, guard })).rejects.toThrow(
    "selection changed",
  );
  await expect(read()).resolves.toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});

it("rejects a changed replica during session verification before reserving or sending", async () => {
  const mounted = session();
  const sending = deliverArchive(db, mounted, group);
  mounted.binding.local = "library:" + another;
  await expect(sending).rejects.toThrow("selection changed");
  await expect(read()).resolves.toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});

it("preserves independently queued folder work and the group after a stale confirmation", async () => {
  const pending = await stage(group);
  const selected = await selectReplica(
    db,
    { local: binding.local, destination: binding.remote },
    "",
  );
  const operation = await createReplicaFolder(db, selected);
  const key = "outbox/" + operation;
  const saved = await storage.readRow(db, scope, key);
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (store, where, change) => {
      await commit(store, where, { expected: change.expected, rows: [] });
      return commit(store, where, change);
    },
  );
  const reply = outcome(pending, "Accepted");
  await expect(confirm(pending, reply)).rejects.toThrow("generation changed");
  await expect(read()).resolves.toEqual(pending);
  await expect(confirm(pending, reply)).resolves.toBe("Accepted");
  expect(saved).toBeDefined();
  expect(await storage.readRow(db, scope, key)).toEqual(saved);
  await expect(stage(group)).rejects.toThrow(pendingError);
});
