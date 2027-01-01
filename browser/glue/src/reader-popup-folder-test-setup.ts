import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { folder, receipt } from "./linked-folder-test-fixture";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { readerExample, readerPopupFixture } from "./reader-popup-test-fixture";
import { identity, source } from "./linked-archive-test-fixture";
import {
  readerFolderPage,
  readerInvitationMatches,
  inspectReader,
  readerSetting,
  deliverToReader,
} from "./extension-reader-link";
import { openLibrary } from "./client";
import type { PageSnapshot } from "./extension-page";
import type { CapturePermission } from "./capture-consent";

const { request, getAll, query, executeScript } = vi.hoisted(() => ({
  query: vi.fn<() => Promise<{ id: number }[]>>(),
  executeScript: vi.fn<() => Promise<{ result: PageSnapshot }[]>>(),
  request: vi.fn<(permission: CapturePermission) => Promise<boolean>>(),
  getAll: vi.fn<() => Promise<CapturePermission>>(),
}));
vi.mock("./client", () => ({
  api: {
    permissions: { request, getAll },
    tabs: { query },
    scripting: { executeScript },
  },
  openLibrary: vi.fn(),
}));
vi.mock("./extension-reader-link", () => ({
  readerFolderPage: vi.fn(),
  readerTagPage: vi.fn(),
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
const page = { choices: [first], more: false };
const collect = vi.fn((tab: number) => {
  expect(tab).toBe(link.tabId);
  return Promise.resolve({ ...source, selections: [] });
});
const firefox = { protocol: "moz-extension:" };
const permission = { data_collection: ["browsingActivity", "websiteContent"] };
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
export async function chosen() {
  const ui = readerPopupFixture(collect);
  await ui.mount();
  await ui.choose.onclick();
  ui.select.value = folder;
  ui.select.onchange();
  return ui;
}

export {
  query,
  executeScript,
  collect,
  db,
  firefox,
  getAll,
  link,
  name,
  page,
  permission,
  request,
};
