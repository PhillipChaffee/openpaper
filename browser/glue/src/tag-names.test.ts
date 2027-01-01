import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { SourceDigest } from "../../../target/browser-store/openpaper_browser";
import { initializeStore } from "./web";
import { confirmedScope } from "./confirmed";
import {
  readFolderNames,
  refreshFolderNames,
  assignFolderName,
} from "./folder-names";
import { readTagNames, refreshTagNames, assignTagName } from "./tag-names";
import { csrfFor, currentSession, SessionRejected } from "./session";
import { commitRows, openStore, readCheckpoint, readRow } from "./storage";

vi.mock("./session", () => ({
  csrfFor: vi.fn(),
  currentSession: vi.fn(),
  SessionRejected: class extends Error {},
}));
await initializeStore({ module_or_path: browserStoreBinary() });

const uuid = "550e8400-e29b-41d4-a716-446655440000";
const remote = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
};
const binding = {
  local: remote.library,
  remote,
  epoch: "incarnation:" + uuid,
  device: "device:" + uuid,
  incarnation: "incarnation:" + uuid,
  last_sequence: 0,
};
const identity = { ...remote, epoch: binding.epoch, device: binding.device };
const session = { binding, identity, check: () => {} };
const tag = "tag:" + uuid;
const folder = "folder:" + uuid;
const ids = [
  tag,
  ...Array.from(
    { length: 64 },
    (_, i) => "tag:550e8400-e29b-41d4-a716-" + String(i + 1).padStart(12, "0"),
  ),
];
const scope = ["tag-names", ...confirmedScope(binding)];
const lookupPath = "/v2/tags/names";
const label = 'Résumé "雪" & café';
const post = vi.fn<typeof fetch>();
let db: IDBDatabase;

beforeEach(async () => {
  db = await openStore("private-tag-" + crypto.randomUUID(), session.check);
  vi.mocked(currentSession).mockResolvedValue(identity);
  vi.mocked(csrfFor).mockReturnValue("grant");
  vi.stubGlobal("fetch", post);
});
afterEach(() => {
  db.close();
  post.mockReset();
  vi.unstubAllGlobals();
});

/** Return metadata for the requested ordered IDs, echoing the selected destination.
 * @param init - Recorded same-origin POST.
 * @param name - Optional display name in this batch.
 * @returns A synthetic lookup reply accepted by the real Wasm verifier.
 */
function lookup(init: RequestInit | undefined, name: string | null) {
  const request = JSON.parse(
    new TextDecoder().decode(init?.body as Uint8Array),
  ) as { tags: string[] };
  return Response.json({
    destination: remote,
    epoch: binding.epoch,
    names: request.tags.map((id) => ({ tag: id, name })),
  });
}

it("fetches only missing tag IDs in two bounded batches and reopens verified UTF-8 names offline", async () => {
  const selected = { ...session, binding: structuredClone(binding) };
  const batches: string[][] = [];
  post.mockImplementation((path, init) => {
    expect(path).toBe(lookupPath);
    expect(init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      headers: { "X-CSRF-Token": "grant" },
    });
    const { tags } = JSON.parse(
      new TextDecoder().decode(init?.body as Uint8Array),
    ) as { tags: string[] };
    batches.push(tags);
    selected.binding.last_sequence++;
    return Promise.resolve(lookup(init, batches.length === 1 ? label : null));
  });
  await refreshTagNames(db, selected, [...ids, tag]);
  expect(batches).toEqual([ids.slice(0, 64), ids.slice(64)]);
  const dbName = db.name;
  db.close();
  db = await openStore(dbName, session.check);
  expect(await readTagNames(db, selected.binding, ids)).toEqual(
    new Map(ids.slice(0, 64).map((id) => [id, label])),
  );
  await refreshTagNames(db, selected, [tag]);
  expect(post).toHaveBeenCalledTimes(2);
  post.mockImplementationOnce((_path, init) =>
    Promise.resolve(lookup(init, "Later")),
  );
  await refreshTagNames(db, selected, ids);
  expect((await readTagNames(db, binding, ids)).size).toBe(65);
});

it("isolates private kinds and library copies, and keeps the first acknowledged tag name", async () => {
  const assign = { id: tag, name: label };
  post.mockImplementation((_path, init) =>
    Promise.resolve(new Response(init?.body)),
  );
  await assignTagName(db, session, assign);
  expect(post.mock.calls[0]?.[0]).toBe("/v2/tags/name");
  await assignTagName(db, session, assign);
  expect((await readCheckpoint(db, scope, [tag])).generation).toBe(1);
  await expect(
    assignTagName(db, session, { id: tag, name: "Changed" }),
  ).rejects.toThrow("name changed");
  await assignFolderName(db, session, { id: folder, name: "Folder" });
  expect(await readTagNames(db, binding, [tag, folder])).toEqual(
    new Map([[tag, label]]),
  );
  expect(await readFolderNames(db, binding, [tag, folder])).toEqual(
    new Map([[folder, "Folder"]]),
  );
  expect(
    await readTagNames(
      db,
      { ...binding, local: "library:550e8400-e29b-41d4-a716-446655440001" },
      [tag],
    ),
  ).toEqual(new Map());
  const stored = (await readRow(db, scope, "reply/1")) as {
    tags: string;
    bytes: Uint8Array;
    digest: string;
  };
  await commitRows(db, scope, {
    expected: 1,
    rows: [["reply/1", { ...stored, digest: "changed" }]],
  });
  expect(await readTagNames(db, binding, [tag])).toEqual(new Map());
});

it("keeps verified rows after errors and surfaces unsupported lookup, stale replies and grants", async () => {
  post.mockImplementationOnce((_path, init) =>
    Promise.resolve(lookup(init, label)),
  );
  await refreshTagNames(db, session, [tag]);
  post.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(refreshTagNames(db, session, ids)).rejects.toThrow("404");
  post.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(refreshTagNames(db, session, ids)).rejects.toThrow(
    "Tag names are unavailable",
  );
  post.mockResolvedValueOnce(new Response("invalid JSON"));
  await expect(refreshTagNames(db, session, ids)).rejects.toBeDefined();
  vi.mocked(currentSession).mockResolvedValueOnce({
    ...identity,
    account: "other",
  });
  await expect(refreshTagNames(db, session, ids)).rejects.toBeInstanceOf(
    SessionRejected,
  );
  expect(await readTagNames(db, binding, ids)).toEqual(new Map([[tag, label]]));
});

it("rejects cancellation or a switched selection before the affected batch is committed", async () => {
  const controller = new AbortController();
  post.mockImplementationOnce((_path, init) => {
    controller.abort();
    return Promise.resolve(lookup(init, label));
  });
  await expect(
    refreshTagNames(db, { ...session, signal: controller.signal }, [tag]),
  ).rejects.toBeDefined();
  expect(await readTagNames(db, binding, ids)).toEqual(new Map());
  const selected = { ...session, binding: structuredClone(binding) };
  post.mockImplementationOnce((_path, init) =>
    Promise.resolve(lookup(init, label)),
  );
  post.mockImplementationOnce((_path, init) => {
    selected.binding.incarnation = "changed";
    return Promise.resolve(lookup(init, label));
  });
  await expect(refreshTagNames(db, selected, ids)).rejects.toThrow(
    "selection changed",
  );
  expect((await readTagNames(db, binding, ids)).size).toBe(64);
});

it("requires tag receipts from the selected owner within the paired route size limits", async () => {
  const action = { id: tag, name: label };
  await expect(
    assignTagName(db, session, { id: folder, name: label }),
  ).rejects.toBeDefined();
  expect(post).not.toHaveBeenCalled();
  post.mockResolvedValueOnce(new Response(new Uint8Array(4097)));
  await expect(assignTagName(db, session, action)).rejects.toThrow(
    "exceeds the supported size",
  );
  post.mockResolvedValueOnce(new Response(new Uint8Array(32769)));
  await expect(refreshTagNames(db, session, [tag])).rejects.toThrow(
    "exceeds the supported size",
  );
  for (const receipt of [
    {
      destination: {
        ...remote,
        account: "account:550e8400-e29b-41d4-a716-446655440001",
      },
      epoch: binding.epoch,
      tag,
      name: label,
    },
    { destination: remote, epoch: binding.epoch, folder, name: label },
    { destination: remote, epoch: binding.epoch, tag, name: label + "!" },
  ]) {
    post.mockResolvedValueOnce(Response.json(receipt));
    await expect(assignTagName(db, session, action)).rejects.toBeDefined();
  }
  expect(await readTagNames(db, binding, [tag])).toEqual(new Map());
});

const folderReply = (id: string, name: string) =>
  new TextEncoder().encode(
    JSON.stringify({
      destination: remote,
      epoch: binding.epoch,
      names: [{ folder: id, name }],
    }),
  );

it("reopens the original folder cache layout and keeps writing the same receipt fields", async () => {
  const first = folder;
  const last = folder.slice(0, -1) + "1";
  const original = folderReply(first, "Legacy");
  const digest = new SourceDigest();
  digest.update(original);
  const priorScope = [
    "folder-names",
    "confirmed",
    binding.local,
    remote.server,
    remote.account,
    remote.library,
    binding.epoch,
    binding.device,
    binding.incarnation,
  ];
  await commitRows(db, priorScope, {
    expected: 0,
    rows: [
      [first, 1],
      [
        "reply/1",
        {
          folders: JSON.stringify([first]),
          assignment: undefined,
          bytes: original,
          digest: digest.finish(),
        },
      ],
    ],
  });
  expect(await readFolderNames(db, binding, [first])).toEqual(
    new Map([[first, "Legacy"]]),
  );
  expect(post).not.toHaveBeenCalled();
  const receipt = folderReply(last, "Current");
  post.mockResolvedValueOnce(new Response(receipt));
  await refreshFolderNames(db, session, [first, last]);
  const check = new SourceDigest();
  check.update(receipt);
  expect(
    (await readCheckpoint(db, priorScope, [first, last, "reply/2"])).values,
  ).toStrictEqual([
    1,
    2,
    {
      folders: JSON.stringify([last]),
      assignment: undefined,
      bytes: receipt,
      digest: check.finish(),
    },
  ]);
});
