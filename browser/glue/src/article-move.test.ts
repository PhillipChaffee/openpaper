import { expect, it } from "vitest";
import {
  moves,
  read,
  setup,
  message,
  pending,
  item,
} from "./article-edit-fixture";

const first = { id: "folder:first", title: "Read this" } as const;
const second = { id: "folder:second", title: "Read next" };

it("retries only the original folder move after a lost reply and a newer download", async () => {
  const { open, archive, folders } = setup();
  const target = first.id;
  folders.push({ id: target, title: "For later" });
  const { select, move, button, summary, status } = await open();
  expect(select.value).toBe("Root");
  expect(move.disabled).toBe(true);
  select.value = target;
  const change = select.onchange;
  change?.();
  const old = move.onclick;
  expect(move.disabled).toBe(false);
  read.mockResolvedValue({ ...pending, target });
  moves.mockRejectedValueOnce(Error(message));
  await old?.();
  expect(moves.mock.calls[0]?.[2]).toEqual({ item, target });
  expect(summary.folder).toBeNull();
  expect(button.hidden).toBe(true);
  expect(button.onclick).toBeNull();
  expect(status.textContent).toContain("pending");
  expect(select.disabled).toBe(true);
  expect(move.textContent).toBe("Retry folder move");
  summary.folder = target;
  await archive.refresh();
  change?.();
  await old?.();
  expect(moves).toHaveBeenCalledOnce();
  read.mockResolvedValue(undefined);
  await move.onclick?.();
  expect(moves.mock.calls[1]?.[2]).toEqual({
    item,
    target,
    retry: pending.operation,
  });
  expect(button.disabled).toBe(false);
  expect(select.disabled).toBe(false);
  expect(move.disabled).toBe(true);
});

it("keeps a chosen destination through a background read, discarding it when membership changes", async () => {
  const { open, folders, archive } = setup();
  const { group, select, move, summary } = await open();
  expect(group.hidden).toBe(true);
  folders.push(first, second);
  await archive.refresh();
  expect(group.hidden).toBe(false);
  expect(move.disabled).toBe(true);
  select.value = first.id;
  select.onchange?.();
  const old = move.onclick;
  await archive.refresh();
  expect(select.value).toBe(first.id);
  expect(move.disabled).toBe(false);
  await old?.();
  expect(moves).not.toHaveBeenCalled();
  summary.folder = second.id;
  await move.onclick?.();
  expect(moves).not.toHaveBeenCalled();
  await archive.refresh();
  expect(select.value).toBe(second.id);
  expect(move.disabled).toBe(true);
  select.value = "Root";
  select.onchange?.();
  await archive.refresh();
  await move.onclick?.();
  expect(moves.mock.calls[0]?.[2]).toEqual({ item, target: "Root" });
});

it("ignores stale, detached and invalid selections, and locks while any other edit is pending", async () => {
  const { open, folders, archive } = setup();
  folders.push(first);
  const { group, select, move } = await open();
  for (const candidate of ["unknown", "folder:missing"]) {
    select.value = candidate;
    select.onchange?.();
    expect(move.disabled).toBe(true);
    expect(move.onclick).toBeNull();
  }
  select.value = first.id;
  select.onchange?.();
  const old = move.onclick;
  select.value = "Root";
  await old?.();
  select.value = first.id;
  move.isConnected = false;
  await old?.();
  move.isConnected = true;
  read.mockResolvedValueOnce(pending);
  await archive.refresh();
  expect(group.hidden).toBe(true);
  read.mockResolvedValueOnce({ ...pending, item: "other", target: "Root" });
  await archive.refresh();
  expect(group.hidden).toBe(true);
  await old?.();
  expect(moves).not.toHaveBeenCalled();
});

it.each(["moved", "failed", "left"])(
  "restores keyboard focus after a move only if displaced (%s)",
  async (outcome) => {
    const { open, folders, view } = setup();
    folders.push(first);
    const { select, move, summary } = await open();
    select.value = first.id;
    select.onchange?.();
    const body = {};
    Object.assign(document, { activeElement: move, body });
    view.refresh.mockImplementationOnce(() => {
      Object.assign(document, {
        activeElement: outcome === "left" ? {} : body,
      });
      if (outcome === "failed")
        read.mockResolvedValue({ ...pending, target: first.id });
      else summary.folder = first.id;
      return Promise.resolve();
    });
    await move.onclick?.();
    expect(move.focus).toHaveBeenCalledTimes(outcome === "failed" ? 1 : 0);
    expect(select.focus).toHaveBeenCalledTimes(outcome === "moved" ? 1 : 0);
  },
);

it("keeps keyboard navigation available when another tab changes the pending operation", async () => {
  const { open, folders, archive } = setup();
  folders.push(first);
  const { group, select, move, button, status } = await open();
  Object.assign(document, { activeElement: select });
  await archive.refresh();
  expect(select.focus).toHaveBeenCalledOnce();
  read.mockResolvedValueOnce(pending);
  await archive.refresh();
  expect(archive.notice.textContent).toContain("All folders");
  expect(group.hidden).toBe(true);
  expect(button.focus).toHaveBeenCalledOnce();
  Object.assign(document, { activeElement: button });
  read.mockResolvedValueOnce({ ...pending, target: first.id });
  await archive.refresh();
  expect(move.focus).toHaveBeenCalledOnce();
  Object.assign(document, { activeElement: move });
  read.mockRejectedValueOnce(Error(message));
  await archive.refresh();
  expect(group.hidden).toBe(true);
  expect(status.focus).toHaveBeenCalledOnce();
  expect(status.textContent).toContain("Could not verify");
});
