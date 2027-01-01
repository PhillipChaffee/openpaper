import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import {
  inspectReader,
  readerFolderPage,
  readerTagPage,
} from "./extension-reader-link";
import { choiceProtocols, folderTimeout } from "./linked-folder-protocol";
import { retireReceiver } from "./reader-receiver";
import {
  deferred,
  page,
  reader,
  serialized,
  type Injection,
} from "./reader-folder-frame-fixture";

const { execute } = vi.hoisted(() => ({
  execute:
    vi.fn<
      (call: Injection) => Promise<{ result: unknown; documentId: string }[]>
    >(),
}));
vi.mock("./client", () => ({
  api: {
    scripting: { executeScript: execute },
    tabs: { query: () => Promise.resolve([{ id: 9 }]) },
  },
}));
await initializeStore({ module_or_path: browserStoreBinary() });
const { Folder, Tag } = choiceProtocols;
const tag = {
  id: "tag:11111111-1111-4111-8111-111111111111",
  title: "研究 🍃 · Tag 1",
};
const tags = { choices: [tag], more: false };
beforeEach(() => {
  execute
    .mockReset()
    .mockImplementation(async (call) => [
      { result: await serialized(call), documentId: "linked" },
    ]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reads only the explicitly requested kind and rejects mismatched replies on either channel", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  expect(ui.tags).not.toHaveBeenCalled();
  expect(ui.folders).not.toHaveBeenCalled();
  expect(await readerFolderPage(link, 0)).toEqual(page);
  expect(ui.tags).not.toHaveBeenCalled();
  expect(await readerTagPage(link, 0)).toEqual(tags);
  expect(ui.folders).toHaveBeenCalledTimes(1);
  expect(ui.tags).toHaveBeenCalledExactlyOnceWith(0, expect.any(Function));
  expect(ui.panel.dataset["openpaperReceiver"]).toBe(link.marker);
  ui.tags.mockResolvedValueOnce(page);
  await expect(readerTagPage(link, 0)).rejects.toThrow(Tag.unavailable);
  ui.folders.mockResolvedValueOnce(tags);
  await expect(readerFolderPage(link, 0)).rejects.toThrow(Folder.unavailable);
  for (const offset of [-16, 1, 1.1, Number.MAX_SAFE_INTEGER])
    await expect(readerTagPage(link, offset)).rejects.toThrow(Tag.unavailable);
  expect(ui.tags).toHaveBeenCalledTimes(2);
  expect(ui.download.click).not.toHaveBeenCalled();
});

it("ignores a folder reply with the exact tag ticket on an old reader", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  retireReceiver(ui.root);
  ui.panel.dataset["openpaperReceiver"] = link.marker;
  ui.panel.addEventListener(Tag.requestEvent, (event) => {
    const { ticket } = JSON.parse((event as CustomEvent<string>).detail) as {
      ticket: string;
    };
    ui.panel.dispatchEvent(
      new CustomEvent(Folder.replyPrefix + ticket, {
        detail: JSON.stringify(tags),
      }),
    );
  });
  vi.useFakeTimers();
  const pending = expect(readerTagPage(link, 0)).rejects.toThrow(
    Tag.unavailable,
  );
  await vi.advanceTimersByTimeAsync(folderTimeout);
  await pending;
  expect(vi.getTimerCount()).toBe(0);
  expect(ui.tags).not.toHaveBeenCalled();
});

it("completes a concurrent folder read independently and drops the pending tag page on revocation", async () => {
  const ui = reader();
  ui.button.onclick();
  const link = await inspectReader();
  const started = deferred<undefined>();
  const late = deferred<typeof tags>();
  ui.tags.mockImplementationOnce(() => {
    started.resolve(undefined);
    return late.promise;
  });
  const replies: unknown[] = [];
  ui.panel.addEventListener(Tag.requestEvent, (event) => {
    const { ticket } = JSON.parse((event as CustomEvent<string>).detail) as {
      ticket: string;
    };
    ui.panel.addEventListener(Tag.replyPrefix + ticket, (answer) =>
      replies.push((answer as CustomEvent<unknown>).detail),
    );
  });
  const pending = expect(readerTagPage(link, 0)).rejects.toThrow(
    Tag.unavailable,
  );
  await started.promise;
  await expect(readerFolderPage(link, 0)).resolves.toEqual(page);
  expect(replies).toEqual([]);
  ui.button.onclick();
  late.resolve(tags);
  await pending;
  await expect(readerTagPage(link, 0)).rejects.toThrow(Tag.unavailable);
  expect(replies).toEqual([""]);
});
