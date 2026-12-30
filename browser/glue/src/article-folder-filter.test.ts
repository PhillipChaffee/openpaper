import { expect, it } from "vitest";
import {
  type Control,
  first,
  librarySnapshot,
  list,
  read,
  savedBody,
  search,
  second,
  setup,
  untitled,
} from "./articles-fixture";
import { folderFilter } from "./folder-filter";

const folderOne = "folder:550e8400-e29b-41d4-a716-000000000002";
const folderTwo = "folder:550e8400-e29b-41d4-a716-000000000001";
const initialFolders = [folderOne, folderTwo];
const filed = { ...first, folder: folderOne };
const archived = {
  ...untitled,
  folder: folderOne,
  lifecycle: "Archived" as const,
};
const choose = (select: Control, value: string) => {
  select.value = value;
  select.onchange();
};
const submit = (root: Control, query: string) => {
  root.at("input").value = query;
  return root.at("form").onsubmit({ preventDefault() {} });
};
const hidden = (root: Control) => root.find("li").map((row) => row.hidden);

it("includes root articles, empty folders and independent lifecycle, order and search filters", async () => {
  const { root, show } = setup();
  const summaries = [filed, second, archived];
  list.mockResolvedValueOnce(librarySnapshot(summaries, initialFolders));
  await show();
  const folder = root.at("select", 2);
  const rows = root.find("li");
  expect(folder.parent?.hidden).toBe(false);
  expect(folder.value).toBe("all");
  expect(
    folder.children.map(({ textContent, value }) => [textContent, value]),
  ).toEqual([
    ["All folders", "all"],
    ["No folder", "root"],
    ["Folder 1", folderOne],
    ["Folder 2", folderTwo],
  ]);
  expect(hidden(root)).toEqual([false, false, true]);
  choose(folder, folderOne);
  expect(hidden(root)).toEqual([false, true, true]);
  expect(root.at("p").textContent).toBe("1 article in Inbox, Folder 1.");
  choose(folder, "root");
  expect(hidden(root)).toEqual([true, false, true]);
  choose(folder, folderTwo);
  expect(hidden(root)).toEqual([true, true, true]);
  expect(root.at("p").textContent).toBe("0 articles in Inbox, Folder 2.");
  choose(folder, folderOne);
  choose(root.at("select", 1), "all");
  expect(hidden(root)).toEqual([false, true, false]);
  search.mockResolvedValueOnce({
    ...librarySnapshot(summaries, initialFolders),
    matches: [second.id, archived.id],
  });
  await submit(root, "saved");
  expect(hidden(root)).toEqual([true, true, false]);
  choose(root.at("select"), "recent");
  expect(root.find("li")).toEqual([...rows].reverse());
  expect(root.at("p").textContent).toBe(
    "1 matching article in Inbox and Archive, Folder 1.",
  );
  expect(root.at("p", 2).textContent).toBe("3 confirmed articles.");
});

it("preserves selection, existing rows and Back focus when confirmed membership changes", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second]));
  const refresh = await show();
  const folder = root.at("select", 2);
  expect(folder.parent?.hidden).toBe(true);
  const row = root.at("li");
  const button = row.at("button");
  const input = root.at("input");
  list.mockResolvedValueOnce(librarySnapshot([filed, second], [folderOne]));
  await refresh();
  expect(folder.parent?.hidden).toBe(false);
  choose(folder, folderOne);
  Object.assign(document, { activeElement: button });
  list.mockResolvedValueOnce(librarySnapshot([first, second], initialFolders));
  await refresh();
  expect(input.focus).toHaveBeenCalledOnce();
  expect(row.hidden).toBe(true);
  expect(folder.value).toBe(folderOne);
  expect(folder.children.at(-1)?.value).toBe(folderTwo);
  choose(folder, "root");
  read.mockResolvedValueOnce({ text: savedBody });
  await button.onclick();
  const heading = root.at("h2");
  const body = root.at("div", 2);
  list.mockResolvedValueOnce(librarySnapshot([filed, second], initialFolders));
  await refresh();
  expect(root.at("h2")).toBe(heading);
  expect(root.at("div", 2)).toBe(body);
  await root.at("button").onclick();
  expect(root.at("li")).toBe(row);
  expect(row.hidden).toBe(true);
  expect(folder.value).toBe("root");
  expect(input.focus).toHaveBeenCalledTimes(2);
  expect(root.at("p").textContent).toBe("1 article in the library root.");
});

it("uses search's own folder snapshot and ignores obsolete list and search replies", async () => {
  const { root, show } = setup();
  const initial = librarySnapshot([filed, second], [folderOne]);
  const moved = librarySnapshot(
    [{ ...filed, folder: folderTwo }, second],
    initialFolders,
  );
  list.mockResolvedValueOnce(initial);
  const refresh = await show();
  const folder = root.at("select", 2);
  choose(folder, folderOne);
  let listAnswer!: (value: typeof initial) => void;
  list.mockReturnValueOnce(
    new Promise((resolve) => {
      listAnswer = resolve;
    }),
  );
  const old = refresh();
  search.mockResolvedValueOnce({ ...moved, matches: [first.id, second.id] });
  await submit(root, "saved");
  expect(folder.children.at(-1)?.value).toBe(folderTwo);
  expect(hidden(root)).toEqual([true, true]);
  listAnswer(initial);
  await old;
  expect(hidden(root)).toEqual([true, true]);
  expect(folder.children.at(-1)?.value).toBe(folderTwo);
  choose(folder, folderTwo);
  expect(hidden(root)).toEqual([false, true]);
  let searchAnswer!: (value: typeof initial & { matches: string[] }) => void;
  search.mockReturnValueOnce(
    new Promise((resolve) => {
      searchAnswer = resolve;
    }),
  );
  const pending = refresh();
  list.mockResolvedValueOnce(moved);
  await root.at("button", 1).onclick();
  searchAnswer({ ...initial, matches: [first.id] });
  await pending;
  expect(folder.value).toBe(folderTwo);
  expect(hidden(root)).toEqual([false, true]);
  expect(folder.children.at(-1)?.value).toBe(folderTwo);
});

it("exposes every verified folder to the action controller and resets an invalid filter", () => {
  const { root } = setup();
  const input = document.createElement("input");
  root.append(input as unknown as Control);
  const controller = folderFilter(input);
  root.append(controller.caption as unknown as Control);
  expect(controller.folders()).toEqual([]);
  controller.update(initialFolders);
  expect(controller.folders()).toEqual([
    { id: folderOne, title: "Folder 1" },
    { id: folderTwo, title: "Folder 2" },
  ]);
  const selector = controller.select;
  selector.value = folderTwo;
  controller.update([folderOne]);
  expect(selector.value).toBe("all");
  selector.value = "root";
  controller.update(initialFolders);
  expect(selector.value).toBe("root");
  Object.assign(document, { activeElement: selector });
  controller.update([]);
  expect(controller.folders()).toEqual([]);
  expect(controller.caption.hidden).toBe(true);
  expect(selector.value).toBe("all");
  expect((input as unknown as Control).focus).toHaveBeenCalledOnce();
});
