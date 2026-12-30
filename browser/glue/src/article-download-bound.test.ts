import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { downloadArticles } from "./article-download";
import { openStore } from "./storage";
import { initializeStore } from "./web";
import { readResources } from "./resources";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";

await initializeStore({ module_or_path: browserStoreBinary() });
const uuid = "550e8400-e29b-41d4-a716-446655440000";
const destination = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
};
const identity = {
  ...destination,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};
const binding = {
  local: destination.library,
  remote: destination,
  device: identity.device,
  epoch: identity.epoch,
  incarnation: identity.epoch,
  last_sequence: 0,
};

/**
 * Generate independent typed Add events over fixture-shaped plaintext resources.
 * @returns A snapshot that takes more than one bounded download action.
 */
async function longSnapshot() {
  const events: unknown[] = [
    {
      position: 1,
      action: "put",
      kind: "libraries",
      generation: 1,
      id: destination.library,
      body: { id: destination.library, name: "Library" },
    },
  ];
  for (let index = 1; index <= 33; index++) {
    const id = `550e8400-e29b-41d4-a716-${String(index).padStart(12, "0")}`;
    const item = "item:" + id;
    const effect = { command: "Add", item };
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(effect)),
    );
    const payload_hash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    events.push({
      action: "put",
      kind: "items",
      generation: 1,
      position: events.length + 1,
      id: item,
      body: { id: item, text: "Plaintext" },
    });
    events.push({
      action: "typed",
      position: events.length + 1,
      record: {
        position: index,
        effect,
        outcome: {
          operation: "operation:" + id,
          payload_hash,
          result: "Accepted",
        },
        versions: [],
      },
    });
  }
  return events;
}

it("pauses at the per-action page bound and resumes the original snapshot cursor", async () => {
  const db = await openStore("download-page-bound", () => {});
  const events = await longSnapshot();
  const f = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", f);
  vi.stubGlobal("localStorage", {
    getItem: () =>
      JSON.stringify({ device: identity.device, csrf: "local-grant" }),
  });
  const request = { identity, binding, check: vi.fn() };
  const response = (index: number) =>
    Response.json({
      version: 2,
      destination,
      epoch: identity.epoch,
      stream: "stream",
      start: index,
      high_water: events.length,
      events: [events[index]],
      cursor: String(index + 1),
    });
  try {
    f.mockResolvedValueOnce(Response.json(identity));
    for (let index = 0; index < 64; index++)
      f.mockResolvedValueOnce(response(index));
    expect(await downloadArticles(db, request)).toBe(false);
    expect(await readResources(db, binding)).toMatchObject({
      position: 64,
      highWater: events.length,
      cursor: "64",
    });
    expect(f).toHaveBeenCalledTimes(65);
    f.mockResolvedValueOnce(Response.json(identity));
    for (let index = 64; index < events.length; index++)
      f.mockResolvedValueOnce(response(index));
    expect(await downloadArticles(db, request)).toBe(true);
    expect(await readResources(db, binding)).toMatchObject({
      position: events.length,
      highWater: events.length,
    });
    expect(
      JSON.parse(
        new TextDecoder().decode(f.mock.calls[66]?.[1]?.body as Uint8Array),
      ),
    ).toMatchObject({ cursor: "64" });
  } finally {
    db.close();
    vi.unstubAllGlobals();
  }
});
