import { expect, it, vi } from "vitest";
import {
  first,
  list,
  librarySnapshot,
  read,
  savedBody,
  search,
  second,
  setup,
  titleOrder,
  untitled,
} from "./articles-fixture";

it.each([true, false])(
  "brings the article into view only if the heading still owns focus (%s)",
  async (keepFocus) => {
    const { root, show } = setup();
    list.mockResolvedValueOnce(librarySnapshot([first]));
    await show();
    read.mockResolvedValueOnce({ text: savedBody });
    const opening = root.at("li").at("button").onclick();
    Object.assign(document, {
      activeElement: keepFocus ? root.at("h2") : root.at("button"),
    });
    await opening;
    const scroll = root.at("div").scrollIntoView;
    expect(scroll.mock.calls).toEqual(keepFocus ? [[{ block: "start" }]] : []);
  },
);

it("orders existing rows, counts the library, and places new search summaries in the active order", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second, untitled]));
  const refresh = await show();
  const original = root.find("li");
  const select = root.at("select");
  const count = root.at("p", 2);
  expect(count.textContent).toBe("3 confirmed articles.");
  expect(root.at("small").textContent).toBe("Row numbers show recorded order.");
  const focused = root.at("li").at("button");
  Object.assign(document, { activeElement: focused });
  select.value = "recent";
  select.onchange();
  expect(root.find("li")).toEqual([...original].reverse());
  expect(root.at("span").textContent).toBe("03");
  expect(focused.focus).toHaveBeenCalledOnce();
  select.value = "title";
  titleOrder.mockReturnValueOnce(Uint32Array.of(0, 1, 2));
  select.onchange();
  expect(root.find("li")).toEqual(original);
  const added = { ...untitled, id: "added", title: "Alpha" };
  titleOrder.mockReturnValue(Uint32Array.of(3, 0, 1, 2));
  const form = root.at("form");
  root.at("input").value = "alpha";
  search.mockResolvedValueOnce({
    summaries: [first, second, untitled, added],
    folders: [],
    matches: [added.id],
  });
  await form.onsubmit({ preventDefault: vi.fn() });
  expect(root.find("li").slice(1)).toEqual(original);
  expect(root.at("li").at("strong").textContent).toBe("Alpha");
  expect(original.every((row) => row.hidden)).toBe(true);
  expect(count.textContent).toBe("4 confirmed articles.");
  expect(root.at("p").textContent).toBe("1 matching article.");
  search.mockResolvedValueOnce({
    summaries: [first, second, untitled, added],
    folders: [],
    matches: [added.id],
  });
  await refresh();
  expect(root.find("li").slice(1)).toEqual(original);
  select.value = "recorded";
  select.onchange();
  expect(root.find("li").slice(0, 3)).toEqual(original);
});

it("combines Trash with search and folders while excluding trashed articles from normal counts", async () => {
  const { root, show } = setup();
  const folderId = "folder:550e8400-e29b-41d4-a716-000000000002";
  const trashed = { ...first, folder: folderId, lifecycle: "Trashed" as const };
  const archived = { ...second, lifecycle: "Archived" as const };
  const alsoTrashed = { ...untitled, lifecycle: "Trashed" as const };
  const snapshot = librarySnapshot(
    [trashed, archived, alsoTrashed],
    [folderId],
  );
  list.mockResolvedValueOnce(snapshot);
  await show();
  const filter = root.at("select", 1);
  const folder = root.at("select", 2);
  const count = root.at("p", 2);
  const notice = root.at("p");
  const rows = root.find("li");
  const visible = () => rows.filter((row) => !row.hidden);
  expect(filter.children.at(-1)).toMatchObject({
    value: "trash",
    textContent: "Trash",
  });
  expect(visible()).toEqual([]);
  expect(count.textContent).toBe("1 confirmed article.");
  filter.value = "all";
  filter.onchange();
  expect(visible()).toEqual([rows[1]]);
  search.mockResolvedValueOnce({ ...snapshot, matches: [first.id, second.id] });
  root.at("input").value = "saved";
  await root.at("form").onsubmit({ preventDefault: vi.fn() });
  expect(visible()).toEqual([rows[1]]);
  expect(notice.textContent).toBe("1 matching article in Inbox and Archive.");
  filter.value = "archive";
  filter.onchange();
  expect(visible()).toEqual([rows[1]]);
  filter.value = "trash";
  filter.onchange();
  expect(visible()).toEqual([rows[0]]);
  expect(count.textContent).toBe("2 confirmed articles in Trash.");
  expect(notice.textContent).toBe("1 matching article in Trash.");
  folder.value = "root";
  folder.onchange();
  expect(visible()).toEqual([]);
  expect(notice.textContent).toBe(
    "No matching offline articles in Trash, the library root.",
  );
  folder.value = folderId;
  folder.onchange();
  expect(visible()).toEqual([rows[0]]);
});

it("keeps the open reader and focus through downloaded Trash and restore states", async () => {
  const { root, show } = setup();
  const trashed = { ...first, lifecycle: "Trashed" as const };
  list.mockResolvedValueOnce(librarySnapshot([first]));
  const refresh = await show();
  const row = root.at("li");
  const button = row.at("button");
  const filter = root.at("select", 1);
  const input = root.at("input");
  read.mockResolvedValueOnce({ text: savedBody });
  await button.onclick();
  const heading = root.at("h2");
  const body = root.at("div", 2);
  const marker = root.at("small", 1);
  list.mockResolvedValueOnce(librarySnapshot([trashed]));
  await refresh();
  expect(root.at("h2")).toBe(heading);
  expect(root.at("div", 2)).toBe(body);
  expect(marker).toMatchObject({ textContent: "In Trash", hidden: false });
  await root.at("button").onclick();
  expect(input.focus).toHaveBeenCalledOnce();
  expect(row.hidden).toBe(true);
  expect(root.at("p", 2).textContent).toBe("0 confirmed articles.");
  filter.value = "trash";
  filter.onchange();
  expect(row.hidden).toBe(false);
  expect(root.at("p", 2).textContent).toBe("1 confirmed article in Trash.");
  expect(row.find("small").at(-1)).toMatchObject({
    textContent: "In Trash",
    hidden: false,
  });
  Object.assign(document, { activeElement: button });
  list.mockResolvedValueOnce(librarySnapshot([first]));
  await refresh();
  expect(row.hidden).toBe(true);
  expect(input.focus).toHaveBeenCalledTimes(2);
  expect(filter.value).toBe("trash");
  expect(filter.children.at(-1)?.value).toBe("trash");
  expect(root.at("p").textContent).toBe("0 articles in Trash.");
  filter.value = "inbox";
  filter.onchange();
  expect(filter.parent?.hidden).toBe(true);
  expect(filter.children.map(({ value }) => value)).toEqual([
    "inbox",
    "archive",
    "all",
  ]);
  expect(row.hidden).toBe(false);
});
