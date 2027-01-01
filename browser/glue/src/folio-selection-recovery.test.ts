import { beforeEach, expect, it, vi } from "vitest";
import {
  editable,
  deliver,
  pending,
  archiveName,
  all,
  start,
  stories,
  folder,
} from "./folio-selection-fixture";
import {
  first,
  librarySnapshot,
  list,
  second,
  title,
  untitled,
} from "./articles-fixture";
import type { PendingArchive } from "./archive-outbox";

const retry = "Retry";
const group = {
  operation: "original",
  items: [untitled.id, second.id, first.id],
  target: "Archived",
  sequence: 1,
  bytes: Uint8Array.of(1),
} satisfies PendingArchive;

beforeEach(() => vi.resetAllMocks());

it("offers the frozen group after a lost reply and a later download hides all its stories", async () => {
  const { button, control, root, refresh, doc } = await editable();
  await button(all).onclick();
  pending.mockResolvedValue(group);
  deliver.mockRejectedValueOnce(Error("Lost response"));
  const click = control(archiveName).onclick;
  const saving = click();
  expect(control(start).disabled).toBe(true);
  await click();
  await saving;
  expect(doc.activeElement?.textContent).toContain("Could not confirm");
  list.mockResolvedValue(
    librarySnapshot(
      stories.map((s) => ({ ...s, lifecycle: "Archived" as const })),
    ),
  );
  await refresh();
  expect(
    root
      .at("ol")
      .find("li")
      .every((row) => row.hidden),
  ).toBe(true);
  expect(button(retry).parent?.at("span").textContent).toContain(
    "3 articles → Archive",
  );
  expect(root.at("summary").textContent).toBe("Review articles");
  expect(
    root
      .at("ul")
      .find("li")
      .map((row) => row.textContent),
  ).toEqual(["Untitled article", title, title]);
  expect(deliver).toHaveBeenCalledOnce();
  pending.mockResolvedValue(undefined);
  await button(retry).onclick();
  expect(deliver.mock.calls[1]?.[2]).toEqual({
    items: group.items,
    target: group.target,
    retry: group.operation,
  });
  expect(doc.activeElement?.textContent).toBe("Changes saved.");
  expect(button(retry).parent?.hidden).toBe(true);
});

it("retires the retry control after a different operation and rejects stale identities", async () => {
  pending.mockResolvedValue({ ...group, target: folder });
  const { refresh, button, control, doc } = await editable();
  expect(control(start).disabled).toBe(true);
  const old = button(retry);
  const stale = old.onclick;
  expect(old.parent?.at("span").textContent).toContain("Folder 1");
  pending.mockResolvedValue({
    ...group,
    items: ["unavailable", second.id],
    operation: "replacement",
    target: "folder:removed",
  });
  await refresh();
  expect(old.isConnected).toBe(false);
  await stale();
  expect(deliver).not.toHaveBeenCalled();
  pending.mockResolvedValue(undefined);
  deliver.mockResolvedValueOnce("RejectedDeleted");
  await button(retry).onclick();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    items: ["unavailable", second.id],
    target: "folder:removed",
    retry: "replacement",
  });
  expect(doc.activeElement?.textContent).toContain("declined");
});

it("blocks edits during a single pending operation, failed verification or a revoked grant", async () => {
  pending.mockResolvedValue({
    item: first.id,
    target: "Archived",
    operation: "single",
    bytes: group.bytes,
    sequence: 1,
  });
  const { control, button, refresh, events, story, current } = await editable();
  expect(control(start).disabled).toBe(true);
  pending.mockRejectedValue(Error("storage"));
  await refresh();
  expect(control(start).disabled).toBe(true);
  pending.mockResolvedValue(undefined);
  await refresh();
  await button(start).onclick();
  await button(all).onclick();
  const old = control(archiveName).onclick;
  events.dispatchEvent(new Event("hashchange"));
  await old();
  await button(start).onclick();
  await button(all).onclick();
  current.mockReturnValue(false);
  await story().onclick({});
  await control(archiveName).onclick();
  expect(deliver).not.toHaveBeenCalled();
});

it("replaces the Retry button on navigation even when the pending operation is unchanged", async () => {
  pending.mockResolvedValue(group);
  const { button } = await editable();
  const old = button(retry);
  const stale = old.onclick;
  await button(archiveName).onclick();
  expect(old.isConnected).toBe(false);
  await stale();
  expect(deliver).not.toHaveBeenCalled();
  await button(retry).onclick();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    items: group.items,
    target: group.target,
    retry: group.operation,
  });
});

it("retires the sending announcement and live delivery check when the user leaves a shelf", async () => {
  const { button, control, doc } = await editable();
  await button(all).onclick();
  const saving = control(archiveName).onclick();
  const status = doc.activeElement;
  expect(status?.textContent).toContain("Saving");
  const guard = deliver.mock.calls[0]?.[1].check;
  expect(guard).not.toThrow();
  await button("Unread").onclick();
  expect(guard).toThrow("Library selection changed.");
  await saving;
  expect(status?.textContent).toBe("");
});

it("does not dispatch against a changed replica even when the retained list is still attached", async () => {
  const { view, control, button } = await editable();
  await button(all).onclick();
  view.binding.remote.library = "other";
  await control(archiveName).onclick();
  expect(deliver).not.toHaveBeenCalled();
});

it("retires the old Retry immediately on a folder change and preserves the verified operation", async () => {
  pending.mockResolvedValue(group);
  const { root, button } = await editable();
  const old = button(retry);
  const stale = old.onclick;
  const filter = root.at("select", 2);
  filter.value = folder;
  filter.onchange();
  expect(old.isConnected).toBe(false);
  const retained = old.onclick as typeof old.onclick | null;
  await retained?.();
  await stale();
  expect(deliver).not.toHaveBeenCalled();
  const fresh = button(retry);
  expect(fresh).not.toBe(old);
  expect(fresh.isConnected).toBe(true);
  await fresh.onclick();
  expect(deliver).toHaveBeenCalledOnce();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    items: group.items,
    target: group.target,
    retry: group.operation,
  });
});

it("keeps outstanding save feedback out of a newly chosen folder", async () => {
  const { root, button, control, doc } = await editable();
  await button(all).onclick();
  const saving = control(archiveName).onclick();
  const status = doc.activeElement;
  expect(status?.textContent).toContain("Saving");
  const filter = root.at("select", 2);
  filter.value = folder;
  filter.onchange();
  expect(status?.textContent).toBe("");
  await saving;
  expect(status?.textContent).toBe("");
});
