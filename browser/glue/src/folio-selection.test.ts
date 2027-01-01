import { beforeEach, expect, it, vi } from "vitest";
import type { Element } from "./folio-fixture";
import {
  all,
  archiveName,
  confirmTrash,
  deliver,
  editable,
  folder,
  move,
  selected,
  start,
  stories,
  trash,
  type Interactive,
} from "./folio-selection-fixture";

import {
  first,
  list,
  librarySnapshot,
  read,
  search,
  second,
  untitled,
} from "./articles-fixture";
beforeEach(() => vi.resetAllMocks());

const inbox = (id: string) => ({
  id,
  lifecycle: "Inbox",
  generation: 1,
  folder: id === second.id ? folder : null,
});

it("toggles visible rows and ranges in the displayed order without invoking a story", async () => {
  const { story, control, button, root, doc } = await editable();
  expect(button(start).setAttribute).toHaveBeenCalledWith(
    "aria-label",
    "Select articles",
  );
  await story(3).onclick({});
  await story().onclick({ shiftKey: true });
  expect(story(1).setAttribute).toHaveBeenCalledWith(selected, "true");
  expect(story(2).setAttribute).not.toHaveBeenCalledWith(selected, "true");
  await story(1).onclick({});
  expect(story(1).setAttribute).toHaveBeenCalledWith(selected, "false");
  await button("Clear selection").onclick();
  expect(control(archiveName).disabled).toBe(true);
  await button(all).onclick();
  await button("Cancel").onclick();
  expect(doc.activeElement).toBe(button(start));
  expect(deliver).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  await button(start).onclick();
  await story(3).onclick({});
  await story().onclick({ shiftKey: true });
  await control(archiveName).onclick();
  expect(deliver).toHaveBeenCalledOnce();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    items: [untitled.id, second.id, first.id],
    displayed: [untitled.id, second.id, first.id].map(inbox),
    target: "Archived",
  });
  expect(root.at("ol").at("li").hidden).toBe(false);
});

it("requires a second choice for Trash and retires a stale confirmation", async () => {
  const { story, button, control } = await editable();
  await story().onclick({});
  await button(trash).onclick();
  const stale = button(confirmTrash).onclick;
  expect(deliver).not.toHaveBeenCalled();
  await story(1).onclick({});
  await stale();
  expect(deliver).not.toHaveBeenCalled();
  await control(trash).onclick();
  await button(confirmTrash).onclick();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    items: [untitled.id, second.id],
    displayed: [untitled.id, second.id].map(inbox),
    target: "Trashed",
  });
});

it("checks the displayed destination and uses the single edit path for one story", async () => {
  const { story, button, root, control } = await editable();
  await story(1).onclick({});
  const target = root
    .find("select")
    .find((node) =>
      node.setAttribute.mock.calls.some(
        (args) => args[1] === "Destination folder",
      ),
    ) as Interactive;
  target.value = folder;
  target.onchange();
  expect(control(move).disabled).toBe(true);
  target.value = "Root";
  target.onchange();
  const old = button(move).onclick;
  target.value = folder;
  await old();
  expect(deliver).not.toHaveBeenCalled();
  target.value = "Root";
  target.onchange();
  await button(move).onclick();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    item: second.id,
    displayed: [inbox(second.id)],
    target: "Root",
  });
});

it("retires earlier actions on a filter, changed summary, arrival, search or account switch", async () => {
  const { control, button, root, current, refresh } = await editable();
  const action = async () => {
    if (!button(start).hidden) await button(start).onclick();
    await button(all).onclick();
    return control(archiveName).onclick;
  };
  const shelf = await action();
  await button("Unread").onclick();
  await shelf();
  const changed = await action();
  list.mockResolvedValue(
    librarySnapshot([{ ...first, generation: 2 }, ...stories.slice(1)]),
  );
  await refresh();
  await changed();
  const before = await action();
  list.mockResolvedValue(
    librarySnapshot([...stories, { ...first, id: "new" }]),
  );
  await refresh();
  await before();
  const old = await action();
  root.at("input").value = "word";
  search.mockResolvedValue({
    ...librarySnapshot(stories),
    matches: [first.id],
  });
  const searching = root.at("form").onsubmit({ preventDefault() {} });
  await old();
  await searching;
  const expired = await action();
  current.mockReturnValue(false);
  await expired();
  expect(deliver).not.toHaveBeenCalled();
});

it("keeps native keys available, extends Shift ranges, and returns focus on Escape", async () => {
  const { story, button, root, removed, doc } = await editable();
  const list = root.at("nav").parent as Interactive;
  const preventDefault = vi.fn();
  const key = { preventDefault, shiftKey: true, key: " " };
  await story(3).onclick({});
  story().onkeydown({ ...key, key: "Tab" });
  story().onkeydown({ ...key, shiftKey: false });
  expect(preventDefault).not.toHaveBeenCalled();
  story().onkeydown(key);
  story().onkeydown({ ...key, key: "Enter", repeat: true });
  expect(story(1).setAttribute).toHaveBeenCalledWith(selected, "true");
  expect(preventDefault).toHaveBeenCalledTimes(2);
  list.onkeydown({ key: "Escape", defaultPrevented: true });
  expect(button(start).hidden).toBe(true);
  list.onkeydown({ key: "Escape" });
  expect(doc.activeElement).toBe(button(start));
  removed();
  read.mockResolvedValue({ text: "Test" });
  await story().onclick({ detail: 0 });
  expect(read).toHaveBeenCalledOnce();
  removed();
  root.replaceChildren();
  removed();
});

it("selects on a touch hold, ignores scrolling, and consumes the following synthetic click", async () => {
  const { story, button, doc } = await editable();
  await button("Cancel").onclick();
  vi.useFakeTimers();
  try {
    const row = story();
    const touch = {
      pointerType: "touch",
      clientX: 2,
      clientY: 2,
      preventDefault: vi.fn(),
    };
    row.onpointerdown({ ...touch, pointerType: "mouse" });
    row.oncontextmenu({ ...touch, pointerType: "mouse" });
    row.onpointerdown(touch);
    row.onpointermove({ ...touch, clientY: 50 });
    vi.advanceTimersByTime(600);
    expect(button(start).hidden).toBe(false);
    row.onpointerdown(touch);
    row.onpointermove(touch);
    row.oncontextmenu(touch);
    vi.advanceTimersByTime(560);
    row.onpointerup();
    await row.onclick({ detail: 1 });
    expect(row.setAttribute).toHaveBeenLastCalledWith(selected, "true");
    expect(touch.preventDefault).toHaveBeenCalledOnce();
    row.onpointerdown(touch);
    await row.onclick({ detail: 1 });
    expect(row.setAttribute).toHaveBeenLastCalledWith(selected, "false");
    await button("Cancel").onclick();
    expect(doc.activeElement).toBe(row);
    expect(read).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("requires an actionable displayed choice after a sort and submits only current search matches", async () => {
  const { button, control, root, story } = await editable();
  await button(all).onclick();
  const old = control(archiveName).onclick;
  const order = root.at("select");
  order.value = "recorded";
  order.onchange();
  await old();
  root.at("input").value = "word";
  search.mockResolvedValue({
    ...librarySnapshot(stories, [folder]),
    matches: [first.id, untitled.id],
  });
  await root.at("form").onsubmit({ preventDefault() {} });
  await button(start).onclick();
  await story(2).onclick({});
  await button(all).onclick();
  await control(archiveName).onclick();
  expect(deliver).toHaveBeenCalledOnce();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    items: [first.id, untitled.id],
    displayed: [first.id, untitled.id].map(inbox),
    target: "Archived",
  });
});

it("keeps the archive and trash shelves distinct and ignores an abandoned confirmation", async () => {
  const { button, control, refresh } = await editable();
  await button(all).onclick();
  await button(trash).onclick();
  const old = button(confirmTrash).onclick;
  await button("Keep articles").onclick();
  await old();
  await button(archiveName).onclick();
  await button(start).onclick();
  await button(all).onclick();
  expect(control(archiveName).hidden).toBe(true);
  await button("Move to Inbox").onclick();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    item: "archived",
    displayed: [{ ...inbox("archived"), lifecycle: "Archived" }],
    target: "Inbox",
  });
  list.mockResolvedValue(
    librarySnapshot(
      stories.map((s) => ({ ...s, lifecycle: "Trashed" as const })),
      [folder],
    ),
  );
  await refresh();
  await button("Trash").onclick();
  await button(start).onclick();
  await button(all).onclick();
  expect(button(trash).hidden).toBe(true);
  expect(control(archiveName).hidden).toBe(true);
  expect(control(move).disabled).toBe(true);
  await button("Restore to Inbox").onclick();
  expect(deliver.mock.calls[1]?.[2]).toEqual({
    items: stories.map((s) => s.id).reverse(),
    displayed: stories
      .map((s) => ({ ...inbox(s.id), lifecycle: "Trashed" }))
      .reverse(),
    target: "Inbox",
  });
});

it("describes both Trash choices with the current count and destination", async () => {
  const { story, button, doc } = await editable();
  await story().onclick({});
  await story(1).onclick({});
  await button(trash).onclick();
  const keep = button("Keep articles");
  expect(doc.activeElement).toBe(keep);
  const question = keep.parent?.at("span") as Element;
  expect(question.textContent).toBe("Move 2 articles to Trash?");
  expect(question.id).toBeTruthy();
  for (const choice of [keep, button(confirmTrash)]) {
    choice.focus();
    expect(doc.activeElement).toBe(choice);
    expect(choice.setAttribute).toHaveBeenCalledWith(
      "aria-describedby",
      question.id,
    );
  }
  expect(deliver).not.toHaveBeenCalled();
});
