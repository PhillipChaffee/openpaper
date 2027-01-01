import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { folder, other, receipt } from "./linked-folder-test-fixture";
import * as captures from "./connected-capture";
import { folderPageSize } from "./linked-folder-protocol";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { readerExample, readerPopupFixture } from "./reader-popup-test-fixture";
import { identity, linked, source } from "./linked-archive-test-fixture";
import { readPendingCapture, stageConnectedCapture } from "./connected-capture";
import {
  readerFolderPage,
  readerInvitationMatches,
  inspectReader,
  readerSetting,
  setReaderLink,
  deliverToReader,
} from "./extension-reader-link";
import { openLibrary } from "./client";
import type { CapturePermission } from "./capture-consent";

const { request, getAll } = vi.hoisted(() => ({
  request: vi.fn<(permission: CapturePermission) => Promise<boolean>>(),
  getAll: vi.fn<() => Promise<CapturePermission>>(),
}));
vi.mock("./client", () => ({
  api: { permissions: { request, getAll } },
  openLibrary: vi.fn(),
}));
vi.mock("./extension-reader-link", () => ({
  readerFolderPage: vi.fn(),
  readerInvitationMatches: vi.fn(),
  inspectReader: vi.fn(),
  readerSetting: vi.fn(),
  deliverToReader: vi.fn(),
  setReaderLink: vi.fn(),
}));

await initializeStore({ module_or_path: browserStoreBinary() });
const link = { ...readerExample.link, identity };
const name = "<b>ملف 🧪</b> · Folder 1";
const first = { id: folder, title: name };
const last = { id: other, title: "Folder 17" };
const page = { choices: [first], more: false };
const retry = "Retry folder save";
const collect = vi.fn((tab: number) => {
  expect(tab).toBe(link.tabId);
  return Promise.resolve({ ...source, selections: [] });
});
const firefox = { protocol: "moz-extension:" };
const permission = { data_collection: ["browsingActivity", "websiteContent"] };
const saved = "Saved to folder.";
let db: IDBDatabase;

beforeEach(async () => {
  vi.resetAllMocks();
  db = await openStore(crypto.randomUUID(), () => {});
  vi.mocked(openLibrary).mockImplementation(async () => ({
    db: await openStore(db.name, () => {}),
    library: "local",
  }));
  vi.mocked(readerSetting).mockResolvedValue({ generation: 1, link });
  vi.mocked(inspectReader).mockResolvedValue(link);
  vi.mocked(readerFolderPage).mockResolvedValue(page);
  vi.mocked(deliverToReader).mockImplementation((_link, body) => receipt(body));
  vi.mocked(readerInvitationMatches).mockResolvedValue(true);
  vi.stubGlobal("navigator", {
    locks: { request: (_: string, work: () => Promise<void>) => work() },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  vi.unstubAllGlobals();
});

/** Open an explicit folder choice and select its literal first option.
 * @returns The popup still waiting for the final save gesture.
 */
async function chosen() {
  const ui = readerPopupFixture(collect);
  await ui.mount();
  await ui.choose.onclick();
  ui.select.value = folder;
  ui.select.onchange();
  return ui;
}

it("browses one page per gesture, clears selections across pages and returns without sharing", async () => {
  vi.stubGlobal("location", firefox);
  const ui = readerPopupFixture(collect);
  await ui.mount();
  expect(readerFolderPage).not.toHaveBeenCalled();
  expect(ui.choose.hidden).toBe(false);
  vi.mocked(readerFolderPage).mockResolvedValueOnce({ ...page, more: true });
  await ui.choose.onclick();
  expect(readerFolderPage).toHaveBeenCalledExactlyOnceWith(link, 0);
  expect(ui.save.disabled).toBe(true);
  expect(ui.select.value).toBe("");
  expect(ui.send.hidden).toBe(true);
  expect(ui.archive.hidden).toBe(true);
  expect(ui.connect.hidden).toBe(true);
  ui.select.value = folder;
  ui.select.onchange();
  expect(ui.selection.textContent).toBe(name);
  expect(ui.save.disabled).toBe(false);
  const previousChange = ui.select.onchange;
  vi.mocked(readerFolderPage).mockResolvedValueOnce({
    choices: [last],
    more: false,
  });
  await ui.next.onclick();
  expect(readerFolderPage).toHaveBeenLastCalledWith(link, folderPageSize);
  expect(ui.next.hidden).toBe(true);
  expect(ui.previous.hidden).toBe(false);
  previousChange();
  expect(ui.save.disabled).toBe(true);
  expect(ui.selection.textContent).toBe("");
  await ui.previous.onclick();
  expect(readerFolderPage).toHaveBeenLastCalledWith(link, 0);
  expect(ui.save.disabled).toBe(true);
  await ui.cancel.onclick();
  expect(ui.choose.hidden).toBe(false);
  expect(ui.picker.hidden).toBe(true);
  await ui.save.onclick();
  expect(request).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
});

it("allows a return from an empty page and explains an unavailable reader", async () => {
  vi.mocked(readerFolderPage).mockResolvedValueOnce({
    choices: [],
    more: false,
  });
  const ui = readerPopupFixture(collect);
  await ui.mount();
  await ui.choose.onclick();
  expect(ui.selection.textContent).toContain("No folders");
  expect(ui.select.disabled).toBe(true);
  await ui.cancel.onclick();
  vi.mocked(readerFolderPage).mockRejectedValueOnce(
    Error("Folder choices are unavailable."),
  );
  await ui.choose.onclick();
  expect(ui.message.textContent).toContain("unavailable");
  expect(ui.choose.hidden).toBe(false);
});

it("requires a final Firefox gesture and verifies the displayed ID and name before staging", async () => {
  vi.stubGlobal("location", firefox);
  const ui = await chosen();
  expect(request).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
  request.mockResolvedValue(true);
  getAll.mockResolvedValue(permission);
  const complete = ui.save.onclick();
  expect(request).toHaveBeenCalledExactlyOnceWith(permission);
  await complete;
  expect(readerFolderPage).toHaveBeenCalledTimes(2);
  expect(collect).toHaveBeenCalledOnce();
  expect(ui.message.textContent).toBe(saved);
  expect(await readPendingCapture(db, linked)).toBeUndefined();
});

it.each([
  "rename",
  "replacement",
  "detached",
  "wrong option",
  "detached selector",
  "changed visible title",
  "late selection change",
  "competing draft",
  "reader stopped",
])("rejects %s during folder confirmation before capture", async (scenario) => {
  const ui = await chosen();
  vi.mocked(readerFolderPage).mockImplementationOnce(async () => {
    if (scenario === "detached") ui.panel.isConnected = false;
    if (scenario === "competing draft")
      await stageConnectedCapture(db, linked, source);
    return {
      choices: [
        {
          id: scenario === "replacement" ? other : folder,
          title: scenario === "rename" ? "New name" : name,
        },
      ],
      more: false,
    };
  });
  if (scenario === "detached selector") ui.select.isConnected = false;
  if (scenario === "changed visible title")
    ui.selection.textContent = "Another folder";
  if (scenario === "late selection change")
    vi.mocked(readerInvitationMatches)
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(() => {
        ui.select.value = other;
        return Promise.resolve(true);
      });
  if (scenario === "wrong option") ui.select.value = other;
  if (scenario === "reader stopped")
    vi.mocked(readerInvitationMatches).mockResolvedValue(false);
  await ui.save.onclick();
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
  expect(ui.picker.hidden).toBe(true);
  expect(ui.message.textContent).not.toBe(saved);
});

it("shows a competing draft when sharing is denied", async () => {
  vi.stubGlobal("location", firefox);
  const ui = await chosen();
  request.mockImplementationOnce(async () => {
    await stageConnectedCapture(db, linked, source);
    return false;
  });
  await ui.save.onclick();
  expect(ui.message.textContent).toContain("Firefox data sharing permission");
  expect(ui.send.textContent).toBe("Retry send");
  expect(ui.picker.hidden).toBe(true);
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
});

it("recovers the exact immutable original folder on retry after reopening and relinking", async () => {
  const ui = await chosen();
  vi.mocked(deliverToReader).mockRejectedValueOnce(Error("Receipt lost"));
  await ui.save.onclick();
  expect(ui.message.textContent).toMatch(/^Folder save pending\./u);
  const draft = await readPendingCapture(db, linked);
  expect(draft).toMatchObject({
    filing: folder,
    folderTitle: name,
  });
  expect(draft?.beginHash).toMatch(/^[a-f0-9]{64}$/u);
  const next = readerPopupFixture(collect);
  await next.mount();
  expect(next.target.textContent).toContain(name);
  expect(next.target.textContent).toContain(source.title);
  expect(next.send.textContent).toBe(retry);
  expect(next.choose.hidden).toBe(true);
  const relinked = { ...link, tabId: 5, documentId: "new document" };
  vi.mocked(inspectReader).mockResolvedValue(relinked);
  vi.mocked(setReaderLink).mockImplementationOnce(() => {
    vi.mocked(readerSetting).mockResolvedValue({
      link: relinked,
      generation: 2,
    });
    return Promise.resolve();
  });
  await next.connect.onclick();
  await next.connect.onclick();
  expect(setReaderLink).toHaveBeenCalledOnce();
  vi.mocked(readerFolderPage).mockClear();
  await next.send.onclick();
  expect(readerFolderPage).not.toHaveBeenCalled();
  expect(next.message.textContent).toBe("Original folder save confirmed.");
  expect(vi.mocked(deliverToReader).mock.calls[1]).toEqual([
    relinked,
    vi.mocked(deliverToReader).mock.calls[0]?.[1],
  ]);
  expect(collect).toHaveBeenCalledOnce();
});

it("can discard the reviewed folder even if the reader stops and no choices remain", async () => {
  await stageConnectedCapture(db, linked, source, folder, name);
  vi.mocked(readerInvitationMatches).mockResolvedValue(false);
  const ui = readerPopupFixture(collect);
  await ui.mount();
  ui.stop.open = true;
  await ui.remove.onclick();
  expect(ui.message.textContent).toBe("Pending copy removed.");
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  expect(readerFolderPage).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
});

it.each(["send", "remove"] as const)(
  "fences %s against a changed digest for the same ID and folder",
  async (action) => {
    const draft = await stageConnectedCapture(db, linked, source, folder, name);
    const ui = readerPopupFixture(collect);
    await ui.mount();
    ui.stop.open = true;
    vi.spyOn(captures, "readPendingCapture").mockResolvedValueOnce({
      ...draft,
      beginHash: "other",
    });
    await ui[action].onclick();
    expect(ui.message.textContent).toContain("changed");
    expect(await readPendingCapture(db, linked)).toEqual(draft);
    expect(readerFolderPage).not.toHaveBeenCalled();
    expect(deliverToReader).not.toHaveBeenCalled();
  },
);
