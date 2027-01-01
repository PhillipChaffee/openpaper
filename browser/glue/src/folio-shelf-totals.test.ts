import { expect, it, vi } from "vitest";
import {
  first,
  librarySnapshot,
  list,
  read,
  search,
  second,
  untitled,
  type Control,
} from "./articles-fixture";
import { type Element, installed } from "./folio-fixture";
import type { FavoriteControls } from "./favorite-controls";
import type { ArticleSnapshot } from "./resources";

const shelfNames = ["Reading list", "Favorites", "Archive", "Trash"];
const badge = (button: Control | undefined) =>
  button
    ?.find("span")
    .find((node) => (node as Element).className === "folio-shelf-total");
const totals = (nav: Control) =>
  shelfNames.map(
    (name) =>
      badge(nav.find("button").find((node) => node.textContent === name))
        ?.textContent || undefined,
  );
const noTotals = [undefined, undefined, undefined, undefined];
const emptyTotals = ["0", "0", "0", "0"];
const description = "aria-description";
const archived = { ...second, lifecycle: "Archived" as const };
const trashed = { ...untitled, lifecycle: "Trashed" as const };
const heldSnapshot = () => {
  let resolve!: (snapshot: ArticleSnapshot) => void;
  const promise = new Promise<ArticleSnapshot>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const choose = (control: Control, value: string) => {
  control.value = value;
  control.onchange();
};

it("waits for a confirmed local snapshot through pending and failed offline reads", async () => {
  const { root, show, button } = installed();
  vi.stubGlobal("navigator", { onLine: false });
  list.mockRejectedValueOnce(Error("storage unavailable"));
  const showing = show();
  const nav = root.at("nav");
  expect(totals(nav)).toEqual(noTotals);
  const refresh = await showing;
  await button("Unread").onclick();
  expect(totals(nav)).toEqual(noTotals);
  expect(button("Reading list").setAttribute).not.toHaveBeenCalledWith(
    description,
    expect.anything(),
  );
  list.mockResolvedValueOnce(librarySnapshot([]));
  await refresh();
  expect(totals(nav)).toEqual(emptyTotals);
  for (const name of shelfNames) {
    expect(button(name).setAttribute).toHaveBeenCalledWith(
      description,
      "0 downloaded articles",
    );
    expect(badge(button(name))?.setAttribute).toHaveBeenCalledWith(
      "aria-hidden",
      "true",
    );
  }
  expect(badge(button("Folders"))).toBeUndefined();
  expect(badge(button("Notes"))).toBeUndefined();
});

it("counts each downloaded ID once across tag, folder, shelf, progress, sort and search choices", async () => {
  const { root, button, show, visibility } = installed();
  const snapshot = {
    summaries: [first, archived, trashed, first],
    folders: ["f"],
    organization: {
      order: [first.id, second.id, untitled.id],
      tags: ["tag:a"],
      memberships: [],
    },
  };
  list.mockResolvedValue(snapshot);
  await show();
  const nav = root.at("nav");
  const expected = ["1", "0", "1", "1"];
  expect(totals(nav)).toEqual(expected);
  await button("Folders").onclick();
  await button("In progress").onclick();
  const tag = root
    .find("select")
    .find((node) => (node as Element).id === "article-tag-filter");
  if (!tag) throw Error("Missing tag filter");
  choose(tag, "tag:a");
  choose(root.at("select"), "recorded");
  expect(visibility()).toEqual([false, false, false]);
  expect(totals(nav)).toEqual(expected);
  search.mockResolvedValueOnce({ ...snapshot, matches: [] });
  root.at("input").value = "absent";
  await root.at("form").onsubmit({ preventDefault: vi.fn() });
  expect(totals(nav)).toEqual(expected);
  expect(search).toHaveBeenCalledOnce();
  expect(list).toHaveBeenCalledOnce();
});

it("repaints local and sibling-tab favorites while preserving the open reader", async () => {
  const { root, show, values, button, events } = installed();
  await show();
  const nav = root.at("nav");
  const favorites = button("Favorites");
  read.mockResolvedValueOnce({ text: "Downloaded" });
  await root.at("li").at("button").onclick();
  const heading = root.at("h2");
  await button("Favorite").onclick();
  expect(totals(nav)).toEqual(["1", "1", "1", "1"]);
  expect(favorites.setAttribute).toHaveBeenCalledWith(
    description,
    "1 downloaded article",
  );
  const key = [...values.keys()][0];
  if (!key) throw Error("Missing favorite");
  values.set(key, "false");
  events.dispatchEvent(
    Object.assign(new Event("storage"), { key, storageArea: localStorage }),
  );
  expect(totals(nav)).toEqual(["1", "0", "1", "1"]);
  expect(root.at("h2")).toBe(heading);
  expect(list).toHaveBeenCalledOnce();
});

it("includes synced favorites in Archive and Inbox and tracks verified trash, restore and additions", async () => {
  const favorites = {
    current: () => true,
    present: vi.fn<FavoriteControls["present"]>(),
    choose: vi.fn(),
    sync: vi.fn(),
  };
  const { root, show, media } = installed(favorites);
  media.matches = true;
  list.mockResolvedValueOnce(librarySnapshot([first, archived, trashed]));
  const refresh = await show();
  const nav = root.at("nav");
  const subscription = favorites.present.mock.lastCall;
  if (!subscription) throw Error("Missing favorite presentation");
  const [rows, repaint] = subscription;
  for (const row of rows) row.favoriteChanged?.(true, true);
  repaint();
  expect(totals(nav)).toEqual(["1", "2", "1", "1"]);
  const shortcut = root
    .find("button")
    .find((node) => (node as Element).className === "folio-trash-shortcut");
  expect(badge(shortcut)?.textContent).toBe("1");
  const added = { ...first, id: "later" };
  list.mockResolvedValueOnce(
    librarySnapshot([
      { ...first, lifecycle: "Archived" },
      { ...archived, lifecycle: "Trashed" },
      untitled,
      added,
    ]),
  );
  await refresh();
  expect(totals(nav)).toEqual(["2", "2", "1", "1"]);
  list.mockResolvedValueOnce(librarySnapshot([first, second, untitled, added]));
  await refresh();
  expect(totals(nav)).toEqual(["4", "3", "0", "0"]);
  expect(badge(shortcut)?.textContent).toBe("0");
});

it("retires a pending account read without copying its totals into a remount", async () => {
  const { root, show } = installed();
  const refresh = await show();
  const old = root.at("nav");
  const readLater = heldSnapshot();
  list.mockReturnValueOnce(readLater.promise);
  const stale = refresh();
  const next = heldSnapshot();
  list.mockReturnValueOnce(next.promise);
  const remount = show();
  const nav = root.at("nav");
  expect(nav).not.toBe(old);
  expect(totals(nav)).toEqual(noTotals);
  next.resolve(librarySnapshot([archived]));
  await remount;
  readLater.resolve(librarySnapshot([first, second]));
  await stale;
  expect(totals(nav)).toEqual(["0", "0", "1", "0"]);
});
