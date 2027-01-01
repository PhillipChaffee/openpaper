import { expect, it, vi } from "vitest";
import { read } from "./articles-fixture";
import { Element, installed } from "./folio-fixture";

const desktop = [
  "Reading list",
  "Favorites",
  "Archive",
  "Notes",
  "Trash",
  "Folders",
];
const phone = [
  "Reading list",
  "Folders",
  "Favorites",
  "Archive",
  "Notes",
  "Trash",
];

it("moves the same shelf controls across the compact breakpoint without changing the selection", async () => {
  const { root, show, button, media, doc, scrollTo, visibility } = installed();
  media.matches = true;
  await show();
  const nav = root.at("nav");
  const names = () => nav.find("button").map((node) => node.textContent);
  const folder = button("Folders");
  const trash = button("Trash");
  const archive = button("Archive");
  const change = () => media.dispatchEvent(new Event("change"));
  expect(names()).toEqual(phone);
  expect(trash.hidden).toBe(true);
  doc.activeElement = folder;
  media.matches = false;
  change();
  expect(names()).toEqual(desktop);
  expect(folder.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(trash.hidden).toBe(false);
  doc.activeElement = trash;
  media.matches = true;
  change();
  expect(names()).toEqual(phone);
  expect(button("Folders")).toBe(folder);
  expect(trash.hidden).toBe(true);
  expect(archive.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(visibility()).toEqual([true, false, false]);
  expect(scrollTo).not.toHaveBeenCalled();
});

it("retires only removed readers' media listeners on selection and teardown", async () => {
  const { root, show, media, removed } = installed();
  const added = vi.spyOn(media, "addEventListener");
  const discarded = vi.spyOn(media, "removeEventListener");
  await show();
  const previous = root.at("nav");
  const previousListener = added.mock.calls[0]?.[1];
  removed();
  expect(discarded).not.toHaveBeenCalled();
  await show();
  const current = root.at("nav");
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  expect(previous.find("button").map((node) => node.textContent)).toEqual(
    desktop,
  );
  expect(current.find("button").map((node) => node.textContent)).toEqual(phone);
  removed();
  expect(discarded).toHaveBeenCalledWith("change", previousListener);
  const currentListener = added.mock.calls[1]?.[1];
  root.replaceChildren();
  removed();
  expect(discarded).toHaveBeenCalledWith("change", currentListener);
  expect(discarded).toHaveBeenCalledTimes(2);
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  expect(current.find("button").map((node) => node.textContent)).toEqual(phone);
});

it("keeps responsive navigation available after reading without disturbing the article", async () => {
  const { root, show, button, media, removed, doc } = installed();
  const discarded = vi.spyOn(media, "removeEventListener");
  await show();
  const nav = root.at("nav");
  read.mockResolvedValue({ text: "Verified" });
  await root.at("li").at("button").onclick();
  const back = button("← Back to articles");
  doc.activeElement = back;
  removed();
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  expect(discarded).not.toHaveBeenCalled();
  expect(back.focus).not.toHaveBeenCalled();
  await back.onclick();
  expect(root.at("nav")).toBe(nav);
  expect(nav.find("button").map((node) => node.textContent)).toEqual(phone);
});

it("retains the installed Settings link after the last button and returns it on removal", async () => {
  const { root, show, media, removed } = installed();
  const settings = new Element("a");
  const actions = { querySelector: vi.fn(() => settings), append: vi.fn() };
  Object.assign(root, { previousElementSibling: actions });
  await show();
  const nav = root.at("nav");
  expect(actions.querySelector).toHaveBeenCalledWith(
    'a[href="#library-settings"]',
  );
  expect(nav.children.at(-1)).toBe(settings);
  for (const matches of [true, false]) {
    media.matches = matches;
    media.dispatchEvent(new Event("change"));
    expect(nav.children.at(-1)).toBe(settings);
  }
  root.replaceChildren();
  removed();
  expect(actions.append).toHaveBeenCalledExactlyOnceWith(settings);
});

it("keeps the same filters in reading order across shelf, folder and width changes", async () => {
  const { root, show, media, doc, button, removed } = installed();
  media.matches = true;
  await show();
  const rows = root.at("ol");
  const lifecycle = root.at("select", 1);
  const folder = root.at("select", 2);
  const list = rows.parent;
  if (!list) throw Error("Missing list");
  const order = () =>
    list.children.flatMap((node) => {
      if (node === rows) return ["stories"];
      if (node.contains(lifecycle)) return ["lifecycle"];
      if (node.contains(folder)) return ["folder"];
      return [];
    });
  const neutral = ["stories", "lifecycle", "folder"];
  const active = ["folder", "stories", "lifecycle"];
  const standard = ["lifecycle", "folder", "stories"];
  expect(order()).toEqual(neutral);
  doc.activeElement = folder;
  folder.value = "root";
  folder.onchange();
  expect(order()).toEqual(active);
  expect(folder.focus).toHaveBeenCalledWith({ preventScroll: true });
  folder.onchange();
  expect(folder.focus).toHaveBeenCalledTimes(1);
  await button("Archive").onclick();
  expect(order()).toEqual(standard);
  await root.at("nav").at("button").onclick();
  expect(order()).toEqual(active);
  folder.value = "all";
  folder.onchange();
  expect(order()).toEqual(neutral);
  doc.activeElement = lifecycle;
  const resize = (matches: boolean) => {
    media.matches = matches;
    media.dispatchEvent(new Event("change"));
  };
  resize(false);
  expect(order()).toEqual(standard);
  expect(lifecycle.focus).toHaveBeenCalledWith({ preventScroll: true });
  resize(true);
  expect(order()).toEqual(neutral);
  root.replaceChildren();
  removed();
  resize(false);
  expect(order()).toEqual(neutral);
});
