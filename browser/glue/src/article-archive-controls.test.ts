import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { articleArchive } from "./article-archive";
import type { LibraryView } from "./article-transport";
import { deliverArchive } from "./archive-delivery";
import {
  PendingLibraryEdit,
  readPendingArchive,
  type PendingArchive,
} from "./archive-outbox";
import type { ArticleSummary } from "./resources";
import { SessionRejected } from "./session";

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
};
const pending: PendingArchive = {
  item,
  target: "Archived",
  operation: "original",
  bytes: Uint8Array.of(3),
  sequence: 1,
};
const message = "private error detail";
const archived = "Move to Inbox";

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
    folders: () => [],
  });
  const open = async (summary = { ...article }) => {
    const before = vi.fn<(button: Control, status: Control) => void>();
    await archive.open({ summary }, { before } as unknown as HTMLElement);
    const pair = before.mock.calls[0];
    if (!pair) throw Error("Missing reading controls");
    const [button, status] = pair;
    return { button, status, summary };
  };
  return { view, archive, open };
}

it("keeps the article and action on the downloaded lifecycle until the feed confirms a change", async () => {
  const { archive, view, open } = setup();
  const { button, status, summary } = await open();
  expect(button.textContent).toBe("Archive");
  expect(archive.notice.hidden).toBe(true);
  expect(moves).not.toHaveBeenCalled();
  view.download.mockResolvedValueOnce(false);
  await button.onclick?.();
  expect(moves.mock.calls[0]?.[2]).toEqual({ item, target: "Archived" });
  expect(view.refresh).toHaveBeenCalledOnce();
  expect(button.textContent).toBe("Archive");
  expect(status.textContent).toContain("Download again");
  summary.lifecycle = "Archived";
  await archive.refresh();
  expect(button.textContent).toBe(archived);
  moves.mockResolvedValueOnce("NoOp");
  await button.onclick?.();
  expect(moves.mock.calls[1]?.[2]).toEqual({ item, target: "Inbox" });
  expect(status.textContent).toBe("");
  expect(view.download).toHaveBeenCalledTimes(2);
});

it("recovers a lost reply and exposes only the original retry even after a lifecycle refresh", async () => {
  const { open, archive } = setup();
  const { button, status, summary } = await open();
  const old = button.onclick;
  read.mockResolvedValue(pending);
  moves.mockRejectedValueOnce(Error(message));
  await old?.();
  expect(button.textContent).toBe("Retry archive");
  expect(status.textContent).toContain("pending");
  expect(status.textContent).not.toContain(message);
  expect(archive.notice.hidden).toBe(false);
  expect(archive.notice.textContent).toContain(title);
  summary.lifecycle = "Archived";
  await archive.refresh();
  await old?.();
  expect(moves).toHaveBeenCalledOnce();
  expect(button.textContent).toBe("Retry archive");
  read.mockResolvedValue(undefined);
  await button.onclick?.();
  expect(moves.mock.calls[1]?.[2]).toEqual({
    item,
    target: "Archived",
    retry: pending.operation,
  });
  expect(button.textContent).toBe(archived);
  expect(archive.notice.hidden).toBe(true);
});

it("refuses to substitute a different article or to create a move from an unreadable queue", async () => {
  const { open, archive } = setup();
  read.mockResolvedValue({ ...pending, item: "other" });
  const { button, status } = await open();
  expect(button.hidden).toBe(true);
  expect(button.onclick).toBeNull();
  expect(archive.notice.textContent).toContain("Other");
  expect(status.textContent).toContain("Another article");
  read.mockRejectedValueOnce(Error(message));
  await archive.refresh();
  expect(status.textContent).toContain("Could not verify");
  expect(archive.notice.textContent).not.toContain(message);
  expect(button.onclick).toBeNull();
  expect(moves).not.toHaveBeenCalled();
  read.mockResolvedValue({ ...pending, target: "Inbox" });
  await archive.refresh();
  expect(button.textContent).toBe("Retry move to Inbox");
  expect(button.disabled).toBe(false);
  expect(button.hidden).toBe(false);
});

it("prevents a double click or a later article from reusing an in-flight confirmation", async () => {
  const { open, archive } = setup();
  const first = await open();
  const send = first.button.onclick;
  let finish = () => {};
  moves.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => {
          resolve("RejectedDeleted");
        };
      }),
  );
  const saving = send?.();
  expect(first.button.disabled).toBe(true);
  await send?.();
  archive.close();
  const other = await open({ ...article, id: "other" });
  expect(other.button.disabled).toBe(true);
  expect(other.status.textContent).toContain("Saving");
  finish();
  await saving;
  expect(moves).toHaveBeenCalledOnce();
  expect(other.button.hidden).toBe(false);
  expect(other.button.disabled).toBe(false);
  expect(other.status.textContent).toBe("");
});

it("fences detached controls, expired grants and late session responses", async () => {
  const { view, open } = setup();
  const { button } = await open();
  button.isConnected = false;
  await button.onclick?.();
  button.isConnected = true;
  view.active.mockReturnValue(false);
  await button.onclick?.();
  expect(moves).not.toHaveBeenCalled();
  view.active.mockReturnValue(true);
  moves.mockRejectedValueOnce(new SessionRejected());
  await button.onclick?.();
  expect(view.recheck).toHaveBeenCalledOnce();
  expect(view.download).not.toHaveBeenCalled();
  moves.mockImplementationOnce((_db, session) => {
    view.active.mockReturnValue(false);
    expect(session.check).toThrow("selection changed");
    return Promise.resolve("Accepted");
  });
  await button.onclick?.();
  expect(view.download).not.toHaveBeenCalled();
  expect(view.refresh).toHaveBeenCalledOnce();
});

it("handles an earlier edit, a rejected move and interrupted feedback without exposing service details", async () => {
  const { open, view } = setup();
  const { button, status } = await open();
  moves.mockRejectedValueOnce(new PendingLibraryEdit());
  await button.onclick?.();
  expect(status.textContent).toContain("Another library edit");
  expect(view.download).not.toHaveBeenCalled();
  moves.mockResolvedValueOnce("RejectedInvalidState");
  await button.onclick?.();
  expect(status.textContent).toContain("declined");
  expect(view.download).toHaveBeenCalledOnce();
  view.refresh.mockRejectedValueOnce(Error(message));
  await button.onclick?.();
  expect(status.textContent).toContain("Could not confirm");
  expect(status.textContent).not.toContain(message);
  expect(button.disabled).toBe(false);
});

it.each([true, false])(
  "discards an obsolete queue read after a newer result, stale failure %s",
  async (fail) => {
    const { open, archive } = setup();
    const { button } = await open();
    let release = () => {};
    read.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          release = () => {
            if (fail) reject(Error(message));
            else resolve(pending);
          };
        }),
    );
    const earlier = archive.refresh();
    await archive.refresh();
    release();
    await earlier;
    expect(archive.notice.hidden).toBe(true);
    expect(button.textContent).toBe("Archive");
    expect(button.disabled).toBe(false);
  },
);
