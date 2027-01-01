import { vi } from "vitest";
import { deliverArchive } from "./archive-delivery";
import { folioEditHead } from "./folio-edit-head";
import {
  db,
  first,
  list,
  librarySnapshot,
  second,
  untitled,
  type Control,
} from "./articles-fixture";
import { installed } from "./folio-fixture";
import { showArticles } from "./articles";
import type { LibraryView } from "./article-transport";

vi.mock("./archive-delivery", () => ({ deliverArchive: vi.fn() }));
vi.mock(import("./folio-edit-head"), async (original) => ({
  ...(await original()),
  folioEditHead: vi.fn(),
}));
vi.mock("./archive-outbox", () => ({
  PendingLibraryEdit: class extends Error {},
}));
vi.mock("./folder-names", () => ({
  readFolderNames: vi.fn(() => Promise.resolve(new Map())),
  refreshFolderNames: vi.fn(async () => {}),
}));

export const deliver = vi.mocked(deliverArchive);
export const pending = vi.mocked(folioEditHead);
export const folder = "folder:destination";
const archived = {
  ...second,
  id: "archived",
  lifecycle: "Archived" as const,
};
export const stories = [first, archived, { ...second, folder }, untitled];
export const all = "Select all shown";
export const trash = "Move to Trash";
export const confirmTrash = "Confirm move to Trash";
export const move = "Move to folder";
export const start = "Select";
export const archiveName = "Archive";
export const selected = "aria-pressed";

export type Interactive = Control & {
  disabled: boolean;
  onkeydown: (event: Partial<KeyboardEvent>) => void;
  onclick: (event?: Partial<MouseEvent>) => Promise<void> | void;
  onpointerdown: (event: Partial<PointerEvent>) => void;
  onpointermove: (event: Partial<PointerEvent>) => void;
  onpointercancel: () => void;
  onpointerup: () => void;
  oncontextmenu: (event: Partial<PointerEvent>) => void;
};

/** Mount the signed-in Folio route with synthetic article and queue reads.
 * @returns Reader surface, controls and the current account fence.
 */
export async function editable() {
  const ui = installed();
  const hasFocus = vi.fn(() => true);
  Object.assign(ui.doc, { hasFocus });
  const { root, button } = ui;
  const binding = {
    local: "local",
    remote: { account: "account", server: "server", library: "library" },
    device: "device",
    epoch: "epoch",
    incarnation: "incarnation",
    last_sequence: 0,
  };
  const view: LibraryView = {
    binding,
    identity: {
      ...binding.remote,
      device: binding.device,
      epoch: binding.epoch,
    },
    active: () => true,
    refresh: vi.fn(async () => {}),
    download: vi.fn(() => Promise.resolve(true)),
    recheck: vi.fn(async () => {}),
  };
  const current = vi.fn(() => true);
  list.mockResolvedValue(librarySnapshot(stories, [folder]));
  deliver.mockResolvedValue("Accepted");
  const refresh = await showArticles(root as unknown as HTMLElement, db, {
    archive: view,
    binding,
    current,
  });
  const story = (index = 0) =>
    root.at("ol").at("li", index).at("button") as Interactive;
  const control = (name: string) =>
    root
      .find("button")
      .filter((node) => node.textContent === name)
      .at(-1) as Interactive;
  await button(start).onclick();
  return { ...ui, current, view, refresh, story, control, hasFocus };
}
