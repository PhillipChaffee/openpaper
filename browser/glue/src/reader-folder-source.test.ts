import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { binding, change, publish } from "./resource-page-fixture";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { readerFolderSource } from "./reader-folder-source";
import * as local from "./folder-names";

await initializeStore({ module_or_path: browserStoreBinary() });
const folderId = (i: number) =>
  "folder:550e8400-e29b-41d4-a716-" + String(40 - i).padStart(12, "0");
const ids = Array.from({ length: 17 }, (_, i) => folderId(i));
const identity = {
  ...binding.remote,
  device: binding.device,
  epoch: binding.epoch,
};
let db: IDBDatabase;
const check = () => {};
beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), check);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("pages confirmed empty folders in creation order and reads only the selected local names", async () => {
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  const names = vi.spyOn(local, "readFolderNames").mockResolvedValue(
    new Map([
      [folderId(0), "研究 <&>"],
      [folderId(1), "研究 <&>"],
      [folderId(16), "Later"],
    ]),
  );
  const read = readerFolderSource(db, { identity, binding });
  expect(await read(0, check)).toEqual({ choices: [], more: false });
  expect(names).not.toHaveBeenCalled();
  await publish(
    db,
    "folders",
    await Promise.all(
      ids.map((folder, i) =>
        change(i + 1, { command: "CreateFolder", folder }, i + 1),
      ),
    ),
  );
  const page = await read(0, check);
  expect(page.more).toBe(true);
  expect(page.choices.map(({ id }) => id)).toEqual(ids.slice(0, 16));
  expect(page.choices.slice(0, 3).map(({ title }) => title)).toEqual([
    "研究 <&> · Folder 1",
    "研究 <&> · Folder 2",
    "Folder 3",
  ]);
  expect(names).toHaveBeenLastCalledWith(db, binding, ids.slice(0, 16));
  expect(await read(16, check)).toEqual({
    choices: [{ id: ids[16], title: "Later · Folder 17" }],
    more: false,
  });
  expect(names).toHaveBeenLastCalledWith(db, binding, ids.slice(16));
  expect(await read(32, check)).toEqual({ choices: [], more: false });
  expect(network).not.toHaveBeenCalled();
});

it("fences mismatched accounts, replaced bindings and revocation during the local read", async () => {
  const selected = structuredClone({ binding, identity });
  const read = readerFolderSource(db, selected);
  selected.identity.account = "account:" + crypto.randomUUID();
  await expect(read(0, check)).rejects.toThrow("Folder choices");
  selected.identity = identity;
  selected.binding.local = "library:" + crypto.randomUUID();
  await expect(read(0, check)).rejects.toThrow("Folder choices");
  selected.binding = binding;
  await publish(db, "one", [
    await change(1, { command: "CreateFolder", folder: ids[0] }, 1),
  ]);
  let active = true;
  vi.spyOn(local, "readFolderNames").mockImplementationOnce(() => {
    active = false;
    return Promise.resolve(new Map());
  });
  await expect(
    read(0, () => {
      if (!active) throw Error("Revoked");
    }),
  ).rejects.toThrow("Revoked");
});
