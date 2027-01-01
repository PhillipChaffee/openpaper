import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { binding, change, publish } from "./resource-page-fixture";
import { commitRows, openStore } from "./storage";
import { readerChoiceSource } from "./reader-folder-source";
import { cacheNames } from "./private-names-cache";
import * as local from "./tag-names";
import * as resources from "./resources";

await initializeStore({ module_or_path: browserStoreBinary() });
const ids = Array.from(
  { length: 17 },
  (_, index) =>
    "tag:550e8400-e29b-41d4-a716-" + String(40 - index).padStart(12, "0"),
);
const check = () => {};
const identity = {
  ...binding.remote,
  device: binding.device,
  epoch: binding.epoch,
};
let db: IDBDatabase;
beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), check);
  await commitRows(db, ["library", binding.local], {
    expected: 0,
    rows: [["binding", JSON.stringify(binding)]],
  });
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("pages creation-ordered confirmed tags and reads verified names only for that page, offline", async () => {
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  const readNames = vi.spyOn(local, "readTagNames");
  const read = readerChoiceSource(db, { identity, binding }, "Tag");
  const empty = { choices: [], more: false };
  expect(await read(0, check)).toEqual(empty);
  expect(readNames).not.toHaveBeenCalled();
  await publish(
    db,
    "tags",
    await Promise.all(
      ids.map((tag, i) => change(i + 1, { command: "CreateTag", tag }, i + 1)),
    ),
  );
  const label = "研究 🌿 <&>";
  const named = [ids[0], ids[1], ids[16]];
  await cacheNames(
    db,
    { kind: "tag", binding },
    {
      reply: {
        ids: JSON.stringify(named),
        assignment: undefined,
        bytes: new TextEncoder().encode(
          JSON.stringify({
            destination: binding.remote,
            epoch: binding.epoch,
            names: named.map((tag) => ({ tag, name: label })),
          }),
        ),
      },
      guard: check,
    },
  );
  const page = await read(0, check);
  expect(page.more).toBe(true);
  expect(page.choices.map(({ id }) => id)).toEqual(ids.slice(0, 16));
  expect(page.choices.slice(0, 3).map(({ title }) => title)).toEqual([
    label + " · Tag 1",
    label + " · Tag 2",
    "Tag 3",
  ]);
  expect(await read(16, check)).toEqual({
    choices: [{ id: ids[16], title: label + " · Tag 17" }],
    more: false,
  });
  expect(await read(32, check)).toEqual(empty);
  expect(readNames.mock.calls.map((call) => call[2])).toEqual([
    ids.slice(0, 16),
    ids.slice(16),
  ]);
  expect(network).not.toHaveBeenCalled();
});

it("stops before reading tag names when the durable binding changes during checkpoint retrieval", async () => {
  await publish(db, "one", [
    await change(1, { command: "CreateTag", tag: ids[0] }, 1),
  ]);
  const read = readerChoiceSource(db, { identity, binding }, "Tag");
  const names = vi.spyOn(local, "readTagNames");
  const original = resources.resourceCheckpoint;
  vi.spyOn(resources, "resourceCheckpoint").mockImplementationOnce(
    async (...args) => {
      const checkpoint = await original(...args);
      const replacement = {
        ...binding,
        epoch: "incarnation:" + crypto.randomUUID(),
      };
      await commitRows(db, ["library", binding.local], {
        expected: 1,
        rows: [["binding", JSON.stringify(replacement)]],
      });
      return checkpoint;
    },
  );
  await expect(read(0, check)).rejects.toThrow("Tag choices are unavailable");
  expect(names).not.toHaveBeenCalled();
});

it.each(["server", "account", "device", "library", "epoch"] as const)(
  "rejects %s drift during a tag name read",
  async (field) => {
    await publish(db, "one", [
      await change(1, { command: "CreateTag", tag: ids[0] }, 1),
    ]);
    const selected = structuredClone({ identity, binding });
    const read = readerChoiceSource(db, selected, "Tag");
    vi.spyOn(local, "readTagNames").mockImplementationOnce(() => {
      selected.identity[field] += "changed";
      return Promise.resolve(new Map());
    });
    await expect(read(0, check)).rejects.toThrow("Tag choices are unavailable");
  },
);
