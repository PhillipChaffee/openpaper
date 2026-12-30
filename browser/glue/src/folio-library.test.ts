import { expect, it, vi } from "vitest";
import {
  first,
  list,
  librarySnapshot,
  position,
  read,
  second,
} from "./articles-fixture";
import { installed, type Element } from "./folio-fixture";

const archiveShelf = "Archive";
const back = "← Back to articles";
const pressed = "aria-pressed";

it("starts with the most recently saved article and retains the recorded order option", async () => {
  const { root, show } = installed();
  const original = { ...first, title: "Original" };
  const latest = { ...second, title: "New arrival" };
  list.mockResolvedValue(librarySnapshot([original, latest]));
  await show();
  const titles = () => root.find("strong").map((item) => item.textContent);
  const order = root.at("select");
  expect(order.value).toBe("recent");
  expect(titles()).toEqual([latest.title, original.title]);
  order.value = "recorded";
  order.onchange();
  expect(titles()).toEqual([original.title, latest.title]);
});

it("uses confirmed shelf membership, device reading progress and stable row focus", async () => {
  const { root, show, button, visibility, scrollTo } = installed();
  await show();
  expect(root.find("h2")).toHaveLength(0);
  expect(visibility()).toEqual([true, false, false]);
  expect(root.at("nav").find("li")).toHaveLength(0);
  const row = root.at("li").at("button");
  expect(row.find("small").map((node) => node.textContent)).toContain(
    "example.invalid",
  );
  expect(row.find("small").map((node) => node.textContent)).toContain(
    "under 1 min",
  );
  expect(root.at("progress").hidden).toBe(true);
  read.mockResolvedValue({ text: "Verified" });
  await row.onclick();
  await button("Favorite").onclick();
  expect(button("Favorite").setAttribute).toHaveBeenCalledWith(pressed, "true");
  const options = position.mock.lastCall?.[2] as {
    onProgress: (value: number) => void;
  };
  options.onProgress(26);
  await button(back).onclick();
  expect(row.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(scrollTo).toHaveBeenCalledWith(0, 137);
  expect(row.setAttribute).toHaveBeenCalledWith(
    "aria-label",
    expect.stringContaining("Favorite on this device"),
  );
  expect(root.at("progress").value).toBe(26);
  options.onProgress(100);
  await button("Unread").onclick();
  expect(visibility()).toEqual([false, false, false]);
  await button("In progress").onclick();
  expect(visibility()).toEqual([true, false, false]);
  await show();
  await button("Favorites").onclick();
  expect(visibility()).toEqual([true, false, false]);
  await button(archiveShelf).onclick();
  expect(visibility()).toEqual([false, true, false]);
  await button("Trash").onclick();
  expect(visibility()).toEqual([false, false, true]);
  expect(button("Trash").setAttribute).toHaveBeenCalledWith(pressed, "true");
  await button("Folders").onclick();
  expect(root.at("select", 2).focus).toHaveBeenCalledOnce();
  expect(visibility()).toEqual([false, false, false]);
});

it("protects a later item generation and rejects detached favorite and progress events", async () => {
  const { root, show, button } = installed();
  const refresh = await show();
  read.mockResolvedValue({ text: "Verified" });
  await root.at("li").at("button").onclick();
  const favorite = button("Favorite");
  const progress = position.mock.lastCall?.[2] as {
    onProgress: (value: number) => void;
  };
  list.mockResolvedValue(librarySnapshot([{ ...first, generation: 2 }]));
  await refresh();
  expect(root.find("h2")).toHaveLength(0);
  await favorite.onclick();
  progress.onProgress(100);
  await root.at("li").at("button").onclick();
  expect(button("Favorite").setAttribute).toHaveBeenCalledWith(
    pressed,
    "false",
  );
  root.replaceChildren();
  progress.onProgress(16);
  await favorite.onclick();
  await show();
  expect(root.at("progress").hidden).toBe(true);
});

it("keeps excerpts literal and non-web sources out of the hostname label", async () => {
  const { root, show } = installed();
  const excerpt = "A literal <b>title</b> and 雪";
  list.mockResolvedValue(
    librarySnapshot([
      { ...first, url: "mailto:editor@example.invalid", excerpt },
    ]),
  );
  await show();
  const row = root.at("li").at("button");
  const preview = row.find("span").find((item) => item.textContent === excerpt);
  expect(preview).toBeDefined();
  expect(row.setAttribute).toHaveBeenCalledWith(
    "aria-describedby",
    (preview as Element).id,
  );
  expect(row.find("small").map((node) => node.textContent)).toContain(
    "mailto:editor@example.invalid",
  );
  expect(
    row
      .find("small")
      .some((node) => (node as Element).className === "folio-source"),
  ).toBe(false);
});

it("leaves shortcuts in editors, form fields and dialogs alone", async () => {
  const { root, show, doc } = installed();
  await show();
  const shortcut = doc.addEventListener.mock.lastCall?.[1] as (
    event: unknown,
  ) => void;
  const target = root.at("input") as Element;
  const event = { key: "/", target, preventDefault: vi.fn() };
  target.closest.mockReturnValue(target);
  shortcut(event);
  target.closest.mockReturnValue(null);
  shortcut({
    ...event,
    target: Object.assign(target, { isContentEditable: true }),
  });
  expect(event.preventDefault).not.toHaveBeenCalled();
  expect(target.focus).not.toHaveBeenCalled();
});

it("opens compact search, cancels it with Escape and retires the account shortcut", async () => {
  const { root, show, button, doc, removed } = installed();
  await show();
  const trigger = button("Search library");
  const input = root.at("input");
  const form = root.at("form") as Element;
  await trigger.onclick();
  expect(input.focus).toHaveBeenCalledOnce();
  expect(trigger.setAttribute).toHaveBeenCalledWith("aria-expanded", "true");
  form.onkeydown({ key: "Escape", preventDefault: vi.fn() });
  expect(trigger.focus).toHaveBeenCalledOnce();
  const shortcut = doc.addEventListener.mock.lastCall?.[1] as (
    event: unknown,
  ) => void;
  const event = { key: "/", preventDefault: vi.fn() };
  shortcut({ ...event, ctrlKey: true });
  expect(event.preventDefault).not.toHaveBeenCalled();
  shortcut(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  removed();
  expect(doc.removeEventListener).not.toHaveBeenCalled();
  root.replaceChildren();
  removed();
  expect(doc.removeEventListener).toHaveBeenCalledWith("keydown", shortcut);
});

it("repaints the open toggle and Favorites shelf on another tab’s storage changes", async () => {
  const { events, values, root, button, show, visibility } = installed();
  await show();
  read.mockResolvedValue({ text: "Verified" });
  await root.at("li").at("button").onclick();
  await button("Favorite").onclick();
  const key = [...values.keys()][0];
  if (!key) throw Error("Missing favorite key");
  const change = (value: string) => {
    values.set(key, value);
    events.dispatchEvent(
      Object.assign(new Event("storage"), { key, storageArea: localStorage }),
    );
  };
  change("false");
  expect(button("Favorite").setAttribute).toHaveBeenLastCalledWith(
    pressed,
    "false",
  );
  await button(back).onclick();
  await button("Favorites").onclick();
  expect(visibility()).toEqual([false, false, false]);
  change("true");
  expect(visibility()).toEqual([true, false, false]);
});

it("intersects native lifecycle, folder and reading filters", async () => {
  const { show, root, button, visibility } = installed();
  await show();
  const [, lifecycle, folder] = root.find("select");
  if (!lifecycle || !folder) throw Error("Missing filters");
  lifecycle.value = "trash";
  lifecycle.onchange();
  expect(visibility()).toEqual([false, false, true]);
  expect(button("Trash").setAttribute).toHaveBeenLastCalledWith(
    pressed,
    "true",
  );
  folder.value = "root";
  await button("Unread").onclick();
  expect(folder.value).toBe("root");
  await button(archiveShelf).onclick();
  expect(lifecycle.value).toBe("archive");
  lifecycle.value = "all";
  lifecycle.onchange();
  expect(visibility()).toEqual([true, true, false]);
  for (const shelf of root.at("nav").find("button")) {
    expect(shelf.setAttribute).toHaveBeenLastCalledWith(pressed, "false");
  }
});

it("announces both Favorites and Unread when their intersection is empty", async () => {
  const { root, show, button, visibility } = installed();
  await show();
  await button("Favorites").onclick();
  await button("Unread").onclick();
  expect(visibility()).toEqual([false, false, false]);
  expect(root.at("p").textContent).toBe(
    "0 articles in Inbox and Archive, Favorites, Unread.",
  );
});

it("returns from Settings to the selected shelf even without folders", async () => {
  const { button, show, visibility, root, scrollTo } = installed();
  list.mockResolvedValue(librarySnapshot([first]));
  await show();
  const replaceState = vi.fn();
  vi.stubGlobal("history", { state: null, replaceState });
  vi.stubGlobal("location", {
    hash: "#library-settings",
    pathname: "/reader",
    search: "?offline",
  });
  await button("Folders").onclick();
  expect(replaceState).toHaveBeenCalledWith(null, "", "/reader?offline");
  expect(scrollTo).toHaveBeenCalledWith(0, 0);
  expect(visibility()).toEqual([false]);
  expect(root.at("p", 1).textContent).toBe("No folders yet.");
  await button("Reading list").onclick();
  expect(visibility()).toEqual([true]);
  expect(root.at("p", 1).textContent).toBe("");
});

it("opens the first folder from root and retains a chosen folder on return", async () => {
  const { button, show, visibility, root } = installed();
  list.mockResolvedValue(
    librarySnapshot(
      [
        { ...first, folder: "f" },
        { ...second, folder: "g" },
      ],
      ["f", "g"],
    ),
  );
  await show();
  const picker = root.at("select", 2);
  picker.value = "root";
  await button("Folders").onclick();
  expect(picker.value).toBe("f");
  expect(visibility()).toEqual([false, true]);
  picker.value = "g";
  picker.onchange();
  await button("Folders").onclick();
  expect(picker.value).toBe("g");
  expect(visibility()).toEqual([true, false]);
});

it("updates the story name when a starred story is archived", async () => {
  const { root, show, button } = installed();
  const refresh = await show();
  const row = root.at("li").at("button");
  read.mockResolvedValue({ text: "Verified" });
  await row.onclick();
  await button("Favorite").onclick();
  await button(back).onclick();
  list.mockResolvedValue(
    librarySnapshot([{ ...first, lifecycle: "Archived" }]),
  );
  await refresh();
  expect(row.setAttribute).toHaveBeenLastCalledWith(
    "aria-label",
    expect.stringMatching(/Archived.*Favorite on this device/u),
  );
});
