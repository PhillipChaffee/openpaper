import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { downloadArticles } from "./article-download";
import { openStore } from "./storage";
import { initializeStore } from "./web";
import { readResources, searchResources } from "./resources";
import { SessionRejected, sessionKey } from "./session";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";

await initializeStore({ module_or_path: browserStoreBinary() });
const uuid = "550e8400-e29b-41d4-a716-446655440000";
const identity = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};
const binding = {
  local: identity.library,
  remote: {
    server: identity.server,
    account: identity.account,
    library: identity.library,
  },
  device: identity.device,
  epoch: identity.epoch,
  incarnation: identity.epoch,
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
      changes: [record],
    },
  },
} = JSON.parse(fixture) as {
  payload: { Changes: { changes: [{ effect: { item: string } }] } };
};
const item = record.effect.item;
const text = "Offline plaintext 雪";
const signInAgain = "Sign in again";
const prefix = {
  position: 1,
  action: "put",
  kind: "libraries",
  id: identity.library,
  generation: 1,
  body: { id: identity.library, name: "Library" },
};
const put = {
  position: 2,
  action: "put",
  kind: "items",
  id: item,
  generation: 1,
  body: { id: item, title: "Test article", text },
};
const add = { position: 3, action: "typed", record };
const response = (
  start: number,
  events: unknown[],
  continuation: string | { cursor: string; high_water: number },
) =>
  Response.json({
    version: 2,
    destination: binding.remote,
    epoch: identity.epoch,
    stream: "stream",
    start,
    high_water: 3,
    events,
    ...(typeof continuation === "string"
      ? { cursor: continuation }
      : continuation),
  });

/**
 * Stub only the same-origin routes and local device grant for this replica.
 * @returns Observable fetch and a controllable session grant.
 */
function setup() {
  let token = "local-csrf";
  const f = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", f);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) =>
      key === sessionKey
        ? JSON.stringify({ device: identity.device, csrf: token })
        : null,
  });
  const reset = () => {
    token = "changed-csrf";
  };
  const check = vi.fn();
  const request = { identity, binding, check };
  return { f, request, reset };
}
afterEach(() => vi.unstubAllGlobals());

it("sends the exact prepared cursor and confirms a split article across two pages", async () => {
  const { f, request } = setup();
  const db = await openStore("download-poll", () => {});
  try {
    f.mockResolvedValueOnce(Response.json(identity))
      .mockResolvedValueOnce(response(0, [prefix, put], "pending"))
      .mockResolvedValueOnce(response(2, [add], "complete"));
    expect(await downloadArticles(db, request)).toBe(true);
    expect(f.mock.calls.map(([path]) => path)).toEqual([
      "/v1/session",
      "/v2/changes",
      "/v2/changes",
    ]);
    expect(f.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": "local-csrf",
      },
    });
    const poll = (index: number) =>
      new TextDecoder().decode(f.mock.calls[index]?.[1]?.body as Uint8Array);
    expect(JSON.parse(poll(1))).toEqual({
      epoch: identity.epoch,
      cursor: null,
      limit: 2,
      bounded_limit: 64,
    });
    expect(JSON.parse(poll(2))).toEqual({
      epoch: identity.epoch,
      cursor: "pending",
      limit: 2,
      bounded_limit: 64,
    });
    expect(await readResources(db, binding, item)).toMatchObject({
      text,
      position: 3,
      highWater: 3,
    });
  } finally {
    db.close();
  }
});

it("keeps verified articles when the next frame is invalid, unavailable or oversized", async () => {
  const { f, request } = setup();
  const db = await openStore("download-errors", () => {});
  try {
    f.mockResolvedValueOnce(Response.json(identity))
      .mockResolvedValueOnce(response(0, [prefix, put], "pending"))
      .mockResolvedValueOnce(response(2, [add], "complete"));
    await downloadArticles(db, request);
    const before = await readResources(db, binding, item);
    for (const invalid of [
      new Response(null, { status: 426 }),
      new Response(new Uint8Array(1024 * 1024 + 1)),
      new Response(null),
      response(
        3,
        [
          {
            position: 4,
            action: "delete",
            kind: "items",
            id: item,
            generation: 1,
          },
        ],
        { cursor: "unsupported", high_water: 4 },
      ),
    ]) {
      f.mockResolvedValueOnce(Response.json(identity)).mockResolvedValueOnce(
        invalid,
      );
      await expect(downloadArticles(db, request)).rejects.toBeDefined();
      expect(await readResources(db, binding, item)).toEqual(before);
    }
  } finally {
    db.close();
  }
});

it("searches the downloaded checkpoint only after its typed Add", async () => {
  const { f, request } = setup();
  const db = await openStore("download-search", () => {});
  try {
    const empty = { matches: [], summaries: [], folders: [] };
    expect(await searchResources(db, binding, "article")).toEqual(empty);
    f.mockResolvedValueOnce(Response.json(identity))
      .mockResolvedValueOnce(response(0, [prefix, put], "pending"))
      .mockRejectedValueOnce(new TypeError("offline"));
    await expect(downloadArticles(db, request)).rejects.toThrow("offline");
    expect(await searchResources(db, binding, "article")).toEqual(empty);
    f.mockResolvedValueOnce(Response.json(identity)).mockResolvedValueOnce(
      response(2, [add], "complete"),
    );
    expect(await downloadArticles(db, request)).toBe(true);
    const saved = {
      matches: [item],
      folders: [],
      summaries: [
        {
          id: item,
          title: "Test article",
          url: null,
          lifecycle: "Inbox",
          generation: 1,
          folder: null,
          wordCount: 3,
          excerpt: text,
        },
      ],
    };
    expect(await searchResources(db, binding, '"test article"')).toEqual(saved);
    expect(await searchResources(db, binding, "PLAINTEXT")).toEqual(saved);
    expect(await searchResources(db, binding, '"invalid')).toBeUndefined();
  } finally {
    db.close();
  }
});

it("refuses an unverified or changed device and stops a late reply before publication", async () => {
  const { f, request, reset } = setup();
  const db = await openStore("download-race", () => {});
  try {
    f.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(downloadArticles(db, request)).rejects.toThrow(signInAgain);
    f.mockResolvedValueOnce(
      Response.json({
        ...identity,
        account: "account:11111111-1111-4111-8111-111111111111",
      }),
    );
    await expect(downloadArticles(db, request)).rejects.toThrow(signInAgain);
    f.mockResolvedValueOnce(Response.json(identity)).mockImplementationOnce(
      async () => {
        await Promise.resolve();
        reset();
        return response(0, [prefix, put], "pending");
      },
    );
    await expect(downloadArticles(db, request)).rejects.toThrow(
      "Session changed",
    );
    expect(await readResources(db, binding)).toMatchObject({
      generation: 0,
      position: 0,
    });
    expect(f).toHaveBeenCalledTimes(4);
  } finally {
    db.close();
  }
});

it("distinguishes explicit session rejection from an unavailable resource feed", async () => {
  const { f, request } = setup();
  const db = await openStore("download-rejected", () => {});
  try {
    f.mockResolvedValueOnce(Response.json(identity)).mockResolvedValueOnce(
      new Response(null, { status: 401 }),
    );
    await expect(downloadArticles(db, request)).rejects.toBeInstanceOf(
      SessionRejected,
    );
    f.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(downloadArticles(db, request)).rejects.toThrow(
      "Could not verify",
    );
    expect(await readResources(db, binding)).toMatchObject({
      generation: 0,
      position: 0,
    });
  } finally {
    db.close();
  }
});

it("requires the live device grant before requesting any resource page", async () => {
  const { f, request } = setup();
  vi.stubGlobal("localStorage", { getItem: () => null });
  const db = await openStore("download-no-grant", () => {});
  try {
    f.mockResolvedValueOnce(Response.json(identity));
    await expect(downloadArticles(db, request)).rejects.toThrow(signInAgain);
    expect(f).toHaveBeenCalledTimes(1);
    expect(await readResources(db, binding)).toMatchObject({
      generation: 0,
      position: 0,
    });
  } finally {
    db.close();
  }
});
