import { expect, it } from "vitest";
import {
  article,
  item,
  message,
  moves,
  pending,
  read,
  setup,
} from "./article-edit-fixture";

const target = "Trashed";
const trashRequest = { item, target };
const restore = "Restore to Inbox";
const folder = { id: "folder:reading", title: "For later" } as const;

it.each(["Inbox", "Archived"] as const)(
  "keeps a %s article until confirmed and offers only Restore in Trash",
  async (lifecycle) => {
    const { archive, open, folders } = setup();
    folders.push(folder);
    const current = { ...article, lifecycle, folder: folder.id };
    const { summary, button, trash, group, move, select } = await open(current);
    expect(trash.hidden).toBe(false);
    expect(trash.textContent).toBe("Move to Trash");
    expect(group.hidden).toBe(false);
    Object.assign(document, { activeElement: trash });
    const original = trash.onclick;
    await original?.();
    expect(moves.mock.calls[0]?.[2]).toEqual(trashRequest);
    expect(summary.lifecycle).toBe(lifecycle);
    expect(trash.focus).toHaveBeenCalledOnce();
    summary.lifecycle = target;
    await archive.refresh();
    expect(button.focus).toHaveBeenCalledOnce();
    expect(trash.hidden).toBe(true);
    expect(trash.onclick).toBeNull();
    expect(group.hidden).toBe(true);
    expect(move.onclick).toBeNull();
    expect(select.onchange).toBeNull();
    expect(button.textContent).toBe(restore);
    await original?.();
    expect(moves).toHaveBeenCalledOnce();
    await button.onclick?.();
    expect(moves.mock.calls[1]?.[2]).toEqual({ item, target: "Inbox" });
    summary.lifecycle = "Inbox";
    await archive.refresh();
    expect(group.hidden).toBe(false);
    expect(select.value).toBe(folder.id);
    expect(button.textContent).toBe("Archive");
    expect(trash.hidden).toBe(false);
  },
);

it("retries the exact lost Trash receipt even when a new download has confirmed the change", async () => {
  const { open, archive } = setup();
  const { trash, summary, status, button } = await open();
  read.mockResolvedValue({ ...pending, target });
  moves.mockRejectedValueOnce(Error(message));
  await trash.onclick?.();
  expect(status.textContent).toContain("pending");
  expect(status.textContent).not.toContain(message);
  expect(archive.notice.textContent).toContain("Trash");
  expect(trash.hidden).toBe(true);
  expect(button.textContent).toBe("Retry move to Trash");
  summary.lifecycle = target;
  await archive.refresh();
  expect(button.textContent).toBe("Retry move to Trash");
  read.mockResolvedValue(undefined);
  await button.onclick?.();
  expect(moves.mock.calls[1]?.[2]).toEqual({
    ...trashRequest,
    retry: pending.operation,
  });
  expect(button.textContent).toBe(restore);
  expect(archive.notice.hidden).toBe(true);
});

it("blocks new actions in Trash but keeps a previously queued folder move recoverable", async () => {
  const { open, archive, folders } = setup();
  folders.push(folder);
  read.mockResolvedValue({ ...pending, target: folder.id });
  const { trash, move, group, button } = await open({
    ...article,
    lifecycle: target,
  });
  expect(trash.hidden).toBe(true);
  expect(button.hidden).toBe(true);
  expect(group.hidden).toBe(false);
  expect(move.textContent).toBe("Retry folder move");
  await move.onclick?.();
  expect(moves.mock.calls[0]?.[2]).toEqual({
    item,
    target: folder.id,
    retry: pending.operation,
  });
  read.mockResolvedValue(undefined);
  await archive.refresh();
  expect(group.hidden).toBe(true);
  expect(button.textContent).toBe(restore);
});

it("prevents a stale Trash action when confirmation belongs to another item or cannot be checked", async () => {
  const { open, archive } = setup();
  const { trash, button } = await open();
  const original = trash.onclick;
  read.mockResolvedValueOnce({ ...pending, item: "other" });
  await archive.refresh();
  expect(trash.hidden).toBe(true);
  expect(button.hidden).toBe(true);
  read.mockRejectedValueOnce(Error(message));
  await archive.refresh();
  expect(trash.hidden).toBe(true);
  expect(trash.onclick).toBeNull();
  await original?.();
  expect(moves).not.toHaveBeenCalled();
});
