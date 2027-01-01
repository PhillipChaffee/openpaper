import { afterEach, beforeEach, vi } from "vitest";
import { articleArchive } from "./article-archive";
import type { LibraryView } from "./article-transport";
import { deliverArchive } from "./archive-delivery";
import { readPendingArchive, type PendingArchive } from "./archive-outbox";
import type { ArticleSummary } from "./resources";

vi.mock("./archive-delivery", () => ({ deliverArchive: vi.fn() }));
vi.mock("./archive-outbox", () => ({
  PendingLibraryEdit: class extends Error {},
  readPendingArchive: vi.fn(),
}));

class Control {
  textContent = "";
  hidden = false;
  isConnected = true;
  disabled = false;
  setAttribute = vi.fn();
  append = vi.fn<(...children: Control[]) => void>();
  replaceChildren = vi.fn();
  value = "";
  onchange: (() => void) | null = null;
  focus = vi.fn();
  onclick: (() => Promise<void> | void) | null = null;
}
const moves = vi.mocked(deliverArchive);
const read = vi.mocked(readPendingArchive);
const db = {} as IDBDatabase;
const item = "selected";
const title = "An article";
const article: ArticleSummary = {
  id: item,
  title,
  url: null,
  lifecycle: "Inbox",
  generation: 1,
  folder: null,
  wordCount: 0,
};
const pending = {
  item,
  target: "Archived",
  operation: "original",
  bytes: Uint8Array.of(1),
  sequence: 1,
} satisfies PendingArchive;
const message = "private error detail";

beforeEach(() => {
  vi.resetAllMocks();
  read.mockResolvedValue(undefined);
  moves.mockResolvedValue("Accepted");
  vi.stubGlobal("document", { createElement: () => new Control() });
});
afterEach(() => vi.unstubAllGlobals());

/** Mount one selected replica with controllable feed and transport responses.
 * @returns A real controller with synthetic DOM controls and instrumented actions.
 */
function setup() {
  const folders: { id: string; title: string }[] = [];
  const view = {
    binding: {} as LibraryView["binding"],
    identity: {} as LibraryView["identity"],
    active: vi.fn(() => true),
    recheck: vi.fn(() => Promise.resolve()),
    refresh: vi.fn(() => Promise.resolve()),
    download: vi.fn(() => Promise.resolve(true)),
  };
  const archive = articleArchive(db, view, {
    title: (id) => (id === item ? title : "Other"),
    folders: () => folders,
  });
  const open = async (summary = { ...article }) => {
    const before =
      vi.fn<(button: Control, trash: Control, status: Control) => void>();
    await archive.open({ summary }, { before } as unknown as HTMLElement);
    const pair = before.mock.calls[0];
    if (!pair) throw Error("Missing reading controls");
    const [button, trash, status] = pair;
    const group = before.mock.calls[1]?.[0];
    const [label, move] = group?.append.mock.calls[0] ?? [];
    const select = label?.append.mock.calls[0]?.[0];
    if (!group || !move || !select) throw Error("Missing folder controls");
    return { button, trash, status, summary, move, select, group };
  };
  return { view, archive, open, folders };
}

export { moves, read, setup, article, message, pending, item, title };
