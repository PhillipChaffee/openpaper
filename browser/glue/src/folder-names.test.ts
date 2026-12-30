import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  assignFolderName,
  readFolderNames,
  refreshFolderNames,
} from "./folder-names";
import { confirmedScope } from "./confirmed";
import { currentSession, csrfFor, SessionRejected } from "./session";
import * as storage from "./storage";

vi.mock("./session", () => ({
  currentSession: vi.fn(),
  csrfFor: vi.fn(),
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
  remote,
  local: remote.library,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
  incarnation: "incarnation:" + uuid,
  last_sequence: 0,
};
const identity = { ...remote, device: binding.device, epoch: binding.epoch };
const session = { binding, identity, check: () => {} };
const scope = ["folder-names", ...confirmedScope(binding)];
const folder = (i: number) =>
  "folder:550e8400-e29b-41d4-a716-" + String(i).padStart(12, "0");
const ids = Array.from({ length: 65 }, (_, i) => folder(i + 1));
const first = folder(1),
  last = folder(65);
const post = vi.fn<typeof fetch>();
let db: IDBDatabase;

beforeEach(async () => {
  db = await storage.openStore("names-" + crypto.randomUUID(), session.check);
  vi.mocked(currentSession).mockResolvedValue(identity);
  vi.mocked(csrfFor).mockReturnValue("grant");
  vi.stubGlobal("fetch", post);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  post.mockReset();
});

type Body = {
  destination: typeof remote;
  epoch: string;
  folders: string[];
  folder: string;
  name: string;
};
/** Decode a synthetic POST from the real transport.
 * @param init - Fetch request.
 * @returns Decoded fixture body.
 */
function body(init?: RequestInit) {
  return JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as Body;
}
/** Produce a successful owner-scoped service lookup.
 * @param folders - Requested fixture keys.
 * @param name - Fixture name for each key.
 * @returns The lookup response.
 */
function lookup(folders: string[], name: (id: string) => string | null) {
  return Response.json({
    destination: remote,
    epoch: binding.epoch,
    names: folders.map((folder) => ({ folder, name: name(folder) })),
  });
}

it("looks up distinct missing IDs in order and caches a large confirmed reply once", async () => {
  const batches: string[][] = [];
  const text = "長".repeat(40);
  post.mockImplementation((path, init) => {
    expect(path).toBe("/v2/folders/names");
    expect(init).toMatchObject({
      credentials: "same-origin",
      method: "POST",
      headers: { "X-CSRF-Token": "grant" },
    });
    const { folders } = body(init);
    batches.push(folders);
    return Promise.resolve(
      lookup(folders, (id) => (id === last ? null : text)),
    );
  });
  await refreshFolderNames(db, session, [...ids, first]);
  expect(batches).toEqual([ids.slice(0, 64), [last]]);
  const saved = await storage.readCheckpoint(db, scope, [
    first,
    folder(2),
    last,
  ]);
  expect(saved.values).toEqual([1, 1, undefined]);
  const dbName = db.name;
  db.close();
  db = await storage.openStore(dbName, session.check);
  expect(await readFolderNames(db, binding, [last, first])).toEqual(
    new Map([[first, text]]),
  );
  await refreshFolderNames(db, session, [first]);
  expect(post).toHaveBeenCalledTimes(2);
  post.mockResolvedValueOnce(lookup([last], () => "Later"));
  await refreshFolderNames(db, session, [last]);
  expect(await readFolderNames(db, binding, [last])).toEqual(
    new Map([[last, "Later"]]),
  );
});

it("stores an assignment only after an exact acknowledgement and isolates epochs and devices", async () => {
  post.mockImplementation((path, init) => {
    expect(path).toBe("/v2/folders/name");
    const request = body(init);
    expect(request).toEqual({
      destination: remote,
      epoch: binding.epoch,
      folder: first,
      name: "Notes",
    });
    return Promise.resolve(Response.json(request));
  });
  const action = { id: first, name: "Notes" };
  await assignFolderName(db, session, action);
  await assignFolderName(db, session, action);
  expect((await storage.readCheckpoint(db, scope, [])).generation).toBe(1);
  expect(
    await readFolderNames(db, { ...binding, last_sequence: 10 }, [first]),
  ).toEqual(new Map([[first, "Notes"]]));
  for (const field of ["device", "local", "epoch", "incarnation"] as const)
    expect(
      await readFolderNames(db, { ...binding, [field]: "other" }, [first]),
    ).toEqual(new Map());
  post.mockResolvedValueOnce(
    Response.json({
      destination: remote,
      epoch: binding.epoch,
      folder: last,
      name: "Mismatch",
    }),
  );
  await expect(
    assignFolderName(db, session, { id: last, name: "Requested" }),
  ).rejects.toBeDefined();
  expect(await readFolderNames(db, binding, [last])).toEqual(new Map());
});

it("keeps previous names when service, reply or session validation fails", async () => {
  post.mockResolvedValueOnce(lookup([first], () => "Good"));
  await refreshFolderNames(db, session, [first]);
  for (const response of [
    new Response(null, { status: 404 }),
    new Response(null, { status: 204 }),
    new Response(new Uint8Array(32769)),
    lookup([first], () => "Wrong row"),
    new Response("{"),
  ]) {
    post.mockResolvedValueOnce(response);
    await expect(refreshFolderNames(db, session, [last])).rejects.toBeDefined();
  }
  vi.mocked(currentSession).mockResolvedValueOnce({
    ...identity,
    account: "other",
  });
  await expect(refreshFolderNames(db, session, [last])).rejects.toThrow(
    "Sign in",
  );
  expect(await readFolderNames(db, binding, [first, last])).toEqual(
    new Map([[first, "Good"]]),
  );
});

it("checks the cookie once after a rejected lookup without resending or remounting a valid session", async () => {
  const cookie = vi.mocked(currentSession).mockClear();
  post.mockImplementation(() =>
    Promise.resolve(new Response(null, { status: 401 })),
  );
  await expect(refreshFolderNames(db, session, [first])).rejects.toThrow(
    "Folder names are unavailable",
  );
  expect(cookie).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledOnce();
  for (const changed of [null, { ...identity, device: "other" }]) {
    cookie.mockResolvedValueOnce(identity).mockResolvedValueOnce(changed);
    await expect(
      refreshFolderNames(db, session, [first]),
    ).rejects.toBeInstanceOf(SessionRejected);
  }
  cookie
    .mockResolvedValueOnce(identity)
    .mockRejectedValueOnce(Error("Offline"));
  await expect(refreshFolderNames(db, session, [first])).rejects.toBeInstanceOf(
    SessionRejected,
  );
  expect(post).toHaveBeenCalledTimes(4);
  expect(await readFolderNames(db, binding, [first])).toEqual(new Map());
});

it("ignores damaged proof bytes, misdirected indexes and altered request arguments", async () => {
  post.mockResolvedValueOnce(lookup([first], () => "Original"));
  await refreshFolderNames(db, session, [first]);
  const record = (await storage.readRow(db, scope, "reply/1")) as {
    bytes: Uint8Array;
    folders: string;
    digest: string;
  };
  await storage.commitRows(db, scope, { expected: 1, rows: [[last, 1]] });
  expect(await readFolderNames(db, binding, [last])).toEqual(new Map());
  let revision = 2;
  for (const value of [
    { ...record, folders: JSON.stringify([last]) },
    { ...record, bytes: new Uint8Array(32769) },
    { ...record, digest: "changed" },
    null,
  ]) {
    await storage.commitRows(db, scope, {
      expected: revision++,
      rows: [["reply/1", value]],
    });
    expect(await readFolderNames(db, binding, [first])).toEqual(new Map());
  }
});

it("does not publish when selection changes or a durable write fails", async () => {
  const selected = { ...session, binding: structuredClone(binding) };
  post.mockImplementationOnce(() => {
    selected.binding.device = "other";
    return Promise.resolve(lookup([first], () => "Stale"));
  });
  await expect(refreshFolderNames(db, selected, [first])).rejects.toThrow(
    "selection changed",
  );
  vi.spyOn(storage, "commitRows").mockRejectedValueOnce(Error("Quota"));
  post.mockResolvedValueOnce(lookup([first], () => "New"));
  await expect(refreshFolderNames(db, session, [first])).rejects.toThrow(
    "Quota",
  );
  expect(await readFolderNames(db, binding, [first])).toEqual(new Map());
});

it("merges concurrent assignments and never replaces a verified write-once name", async () => {
  post.mockImplementation((_path, init) =>
    Promise.resolve(Response.json(body(init))),
  );
  await Promise.all([
    assignFolderName(db, session, { id: first, name: "A" }),
    assignFolderName(db, session, { id: last, name: "B" }),
  ]);
  expect(await readFolderNames(db, binding, [first, last])).toEqual(
    new Map([
      [first, "A"],
      [last, "B"],
    ]),
  );
  await expect(
    assignFolderName(db, session, { id: first, name: "Unexpected" }),
  ).rejects.toThrow("name changed");
  expect(await readFolderNames(db, binding, [first])).toEqual(
    new Map([[first, "A"]]),
  );
});
