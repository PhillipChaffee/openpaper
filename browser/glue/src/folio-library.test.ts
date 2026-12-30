import { expect, it, vi } from "vitest";
import {
  Control,
  first,
  list,
  librarySnapshot,
  position,
  read,
  second,
  setup,
  untitled,
} from "./articles-fixture";
import type { Binding } from "./confirmed";

const archiveShelf = "Archive";
const pressed = "aria-pressed";

const binding: Binding = {
  local: "local",
  remote: { account: "account", server: "server", library: "library" },
  device: "device",
  epoch: "epoch",
  incarnation: "incarnation",
  last_sequence: 0,
};

class Element extends Control {
  id = "";
  className = "";
  classList = { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() };
  getClientRects = () => [0];
  closest = vi.fn();
  click = () => this.onclick();
  dispatchEvent = () => {
    this.onchange();
  };
  onkeydown = vi.fn();
}

/** Mount the installed-reader entry point with deterministic browser storage and events.
 * @returns Retained controls and probes for this confirmed library.
 */
function installed() {
  const root = new Element("root");
  root.id = "offline-articles";
  const { show } = setup(root, binding);
  const doc = {
    createElement: (tag: string) => new Element(tag),
    getElementById: () => true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("document", doc);
  const scrollTo = vi.fn();
  const events = new EventTarget();
  vi.stubGlobal(
    "window",
    Object.assign(events, { scrollX: 0, scrollY: 137, scrollTo }),
  );
  const removals: (() => void)[] = [];
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(callback: () => void) {
        removals.push(callback);
      }
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  const articles = [
    { ...untitled, lifecycle: "Trashed" as const },
    { ...second, lifecycle: "Archived" as const },
    first,
  ];
  list.mockResolvedValue(librarySnapshot(articles, ["f"]));
  const button = (name: string) => {
    const item = root.find("button").find((node) => node.textContent === name);
    if (!item) throw Error("Missing " + name);
    return item;
  };
  const visibility = () => root.find("li").map((row) => !row.hidden);
  return {
    root,
    show,
    button,
    events,
    values,
    visibility,
    scrollTo,
    doc,
    removed: () => {
      for (const callback of removals) callback();
    },
  };
}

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
  await button("← Back to articles").onclick();
  expect(row.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(scrollTo).toHaveBeenCalledWith(0, 137);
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
  expect(visibility()).toEqual([true, true, false]);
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
  expect(preview?.setAttribute).toHaveBeenCalledWith("aria-hidden", "true");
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
  await button("← Back to articles").onclick();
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
