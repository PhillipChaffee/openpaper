import { beforeEach, expect, it, vi } from "vitest";
import {
  all,
  archiveName,
  confirmTrash,
  deliver,
  editable,
  folder,
  move,
  pending,
  selected,
  start,
  stories,
  trash,
  type Interactive,
} from "./folio-selection-fixture";
import {
  first,
  librarySnapshot,
  list,
  search,
  second,
  untitled,
} from "./articles-fixture";
import { StaleArticleSelection } from "./archive-outbox-store";

beforeEach(() => vi.resetAllMocks());
const snapshot = () => structuredClone(librarySnapshot(stories, [folder]));
const results = () => ({
  ...snapshot(),
  matches: [first.id, second.id, untitled.id],
});
type Reader = Awaited<ReturnType<typeof editable>>;
const submit = ({ root }: Reader) => {
  root.at("input").value = "word";
  search.mockResolvedValue(results());
  return root.at("form").onsubmit({ preventDefault() {} });
};
const changeLifecycle = ({ root }: Reader) => {
  const picker = root.at("select", 1);
  picker.value = "all";
  picker.onchange();
};
const clear = ({ button }: Reader) => button("Clear search").onclick();

it("retires the Trash confirmation when native lifecycle changes with identical results", async () => {
  const reader = await editable();
  await submit(reader);
  const { button, visibility } = reader;
  await button(start).onclick();
  await button(all).onclick();
  await button(trash).onclick();
  const old = button(confirmTrash).onclick;
  const before = visibility();
  changeLifecycle(reader);
  expect(visibility()).toEqual(before);
  expect(button(start).hidden).toBe(false);
  await old();
  expect(deliver).not.toHaveBeenCalled();
});

it.each([
  ["lifecycle", changeLifecycle],
  ["search", submit],
  ["clear", clear],
] as const)(
  "replaces pending retry on %s navigation and leaves the original operation available",
  async (_, navigate) => {
    const items = [second.id, first.id];
    const operation = "pending";
    pending.mockResolvedValue({
      items,
      target: "Trashed",
      operation,
      sequence: 1,
      bytes: Uint8Array.of(1),
    });
    const reader = await editable();
    await submit(reader);
    const old = reader.button("Retry");
    const stale = old.onclick;
    const navigating = navigate(reader);
    expect(old.isConnected).toBe(false);
    await navigating;
    await stale();
    expect(deliver).not.toHaveBeenCalled();
    await reader.button("Retry").onclick();
    expect(deliver.mock.calls[0]?.[2]).toEqual({
      items,
      target: "Trashed",
      retry: operation,
    });
  },
);

it.each([
  ["lifecycle", changeLifecycle],
  ["search", submit],
  ["clear", clear],
] as const)(
  "clears saving status on %s navigation and discards delayed feedback",
  async (_, navigate) => {
    const reader = await editable();
    await submit(reader);
    const { button, control, doc } = reader;
    await button(start).onclick();
    await button(all).onclick();
    const saving = control(archiveName).onclick();
    const status = doc.activeElement;
    expect(status?.textContent).toContain("Saving");
    const guard = deliver.mock.calls[0]?.[1].check;
    expect(guard).not.toThrow();
    const navigating = navigate(reader);
    expect(status?.textContent).toBe("");
    expect(guard).toThrow("Library selection changed.");
    await navigating;
    await saving;
    expect(status?.textContent).toBe("");
  },
);

it("pauses new edits during repeated downloads and retires them only after a changed result", async () => {
  const { button, control, root, refresh, story } = await editable();
  await story().onclick({});
  await story(1).onclick({});
  const target = root.at("select", 3) as Interactive;
  target.value = folder;
  target.onchange();
  await button(trash).onclick();
  const confirm = control(confirmTrash);
  for (let i = 0; i < 2; i++) {
    list.mockResolvedValueOnce(snapshot());
    const checking = refresh();
    expect(button(start).hidden).toBe(true);
    expect(confirm.disabled).toBe(true);
    expect(control(archiveName).disabled).toBe(true);
    expect(control(move).disabled).toBe(true);
    await confirm.onclick();
    await checking;
    expect(button(start).hidden).toBe(true);
    expect(confirm.parent?.hidden).toBe(false);
    expect(confirm.disabled).toBe(false);
    expect(control(archiveName).disabled).toBe(false);
    expect(control(move).disabled).toBe(false);
    expect(target.value).toBe(folder);
    expect(story(1).setAttribute).toHaveBeenLastCalledWith(selected, "true");
  }
  const stale = confirm.onclick;
  list.mockResolvedValueOnce(
    librarySnapshot(
      stories.map((s) => ({ ...s, folder })),
      [folder],
    ),
  );
  await refresh();
  expect(button(start).hidden).toBe(false);
  await stale();
  expect(deliver).not.toHaveBeenCalled();
});

it("keeps a dismissed confirmation dismissed during a search refresh, then saves the retained selection", async () => {
  const reader = await editable();
  const { button, control, refresh } = reader;
  await submit(reader);
  await button(start).onclick();
  await button(all).onclick();
  await button(trash).onclick();
  const stale = button(confirmTrash).onclick;
  const checking = refresh();
  await button("Keep articles").onclick();
  await checking;
  await stale();
  expect(button(confirmTrash).parent?.hidden).toBe(true);
  expect(deliver).not.toHaveBeenCalled();
  await control(archiveName).onclick();
  expect(deliver.mock.calls[0]?.[2].items).toEqual([
    untitled.id,
    second.id,
    first.id,
  ]);
});

it("honors cancellation while refreshing and cancels on verification failure", async () => {
  const { button, control, refresh } = await editable();
  await button(all).onclick();
  const checking = refresh();
  await button("Cancel").onclick();
  await checking;
  expect(button(start).hidden).toBe(false);
  await button(start).onclick();
  await button(all).onclick();
  const stale = control(archiveName).onclick;
  list.mockRejectedValueOnce(Error("unreadable"));
  await refresh();
  expect(button(start).hidden).toBe(false);
  expect(control(start).disabled).toBe(true);
  await stale();
  expect(deliver).not.toHaveBeenCalled();
});

it("retires a selection if the refreshed queue has a pending operation", async () => {
  const { button, control, refresh } = await editable();
  await button(all).onclick();
  const stale = control(archiveName).onclick;
  pending.mockResolvedValue({
    items: [first.id, second.id],
    target: "Trashed",
    operation: "pending",
    sequence: 1,
    bytes: Uint8Array.of(1),
  });
  await refresh();
  expect(button(start).hidden).toBe(false);
  expect(control(start).disabled).toBe(true);
  await stale();
  expect(deliver).not.toHaveBeenCalled();
  expect(button("Retry").isConnected).toBe(true);
});

it("explains how to recover when another tab changed the selection", async () => {
  const { button, control, doc } = await editable();
  await button(all).onclick();
  deliver.mockRejectedValueOnce(new StaleArticleSelection());
  await control(archiveName).onclick();
  expect(doc.activeElement?.textContent).toContain(
    "Download articles and select them again.",
  );
});

it("keeps the latest row choice while disabling submissions until the newest read completes", async () => {
  const { button, control, story, refresh } = await editable();
  await story().onclick({});
  await button(trash).onclick();
  const stale = button(confirmTrash).onclick;
  const firstRead = refresh();
  let resolve!: (result: ReturnType<typeof snapshot>) => void;
  list.mockReturnValueOnce(
    new Promise<ReturnType<typeof snapshot>>((done) => {
      resolve = done;
    }),
  );
  const latest = refresh();
  await firstRead;
  await story(1).onclick({});
  expect(control(archiveName).disabled).toBe(true);
  await control(archiveName).onclick();
  resolve(snapshot());
  await latest;
  expect(button(confirmTrash).parent?.hidden).toBe(true);
  await stale();
  expect(deliver).not.toHaveBeenCalled();
  await control(archiveName).onclick();
  expect(deliver.mock.calls[0]?.[2].items).toEqual([untitled.id, second.id]);
});

it("discards a failed search selection even if the Notes source refresh succeeds", async () => {
  const reader = await editable();
  await submit(reader);
  const { button, control, refresh } = reader;
  await button(start).onclick();
  await button(all).onclick();
  const stale = control(archiveName).onclick;
  search.mockRejectedValueOnce(Error("unreadable"));
  await refresh();
  expect(button(start).hidden).toBe(false);
  expect(control(start).disabled).toBe(true);
  await refresh();
  expect(control(start).disabled).toBe(false);
  await stale();
  expect(deliver).not.toHaveBeenCalled();
});

it.each([{ lifecycle: "Trashed" as const }, { folder }])(
  "keeps an Inbox selection when a hidden archived row changes by %o",
  async (change) => {
    const { button, refresh, story, control } = await editable();
    await story().onclick({});
    const next = snapshot();
    const hidden = next.summaries.find((s) => s.lifecycle === "Archived");
    if (!hidden) throw Error("Missing hidden article");
    Object.assign(hidden, change);
    list.mockResolvedValueOnce(next);
    await refresh();
    expect(button(start).hidden).toBe(true);
    expect(story().setAttribute).toHaveBeenLastCalledWith(selected, "true");
    await control(archiveName).onclick();
    expect(deliver.mock.calls[0]?.[2].item).toBe(untitled.id);
  },
);
