import { afterEach, expect, it, vi } from "vitest";
import { showArticles } from "./articles";
import type { Binding } from "./confirmed";
const { list, read, search, titleOrder } = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(),
  search: vi.fn(),
  titleOrder: vi.fn(),
}));
const { position, close } = vi.hoisted(() => ({
  position: vi.fn(),
  close: vi.fn(),
}));
vi.mock("./reading-position", () => ({
  positionKey: vi.fn(() => Promise.resolve("position-key")),
  bindReadingPosition: position,
}));
vi.mock("./resources", () => ({
  listResourceSummaries: list,
  titleOrder,
  readResources: read,
}));
vi.mock("./article-search-client", () => ({ searchInWorker: search }));
const db = {} as IDBDatabase;
const binding = { local: "selected" } as Binding;
const title = "雪 😀 e\u0301";
const savedBody = "Saved body";
const first = { id: "first", title, url: "https://example.invalid/雪" };
const second = { id: "second", title, url: null };
const untitled = { id: "third", title: null, url: null };

class Control {
  children: Control[] = [];
  textContent = "";
  value = "";
  onchange: () => void = () => {};
  onsubmit: (event: { preventDefault: () => void }) => Promise<void> | void =
    () => {};
  hidden = false;
  tabIndex = -1;
  focus = vi.fn();
  contains = vi.fn(
    (node: Control): boolean =>
      node === this || this.children.some((child) => child.contains(node)),
  );
  parent?: Control;
  onclick: () => Promise<void> | void = () => {};
  constructor(public tag: string) {}
  get isConnected(): boolean {
    return this.tag === "root" || !!this.parent?.isConnected;
  }
  setAttribute = vi.fn();
  append(...nodes: Control[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Control[]) {
    for (const node of this.children) delete node.parent;
    this.children = [];
    this.append(...nodes);
  }
  find(tag: string): Control[] {
    return [
      ...(this.tag === tag ? [this] : []),
      ...this.children.flatMap((c) => c.find(tag)),
    ];
  }
  at(tag: string, index = 0) {
    const node = this.find(tag)[index];
    if (!node) throw Error("Missing " + tag);
    return node;
  }
}
const setup = () => {
  position.mockReturnValue(close);
  vi.stubGlobal("document", {
    createElement: (tag: string) => new Control(tag),
  });
  vi.stubGlobal("HTMLElement", Control);
  const root = new Control("root");
  const show = () => showArticles(root as unknown as HTMLElement, db, binding);
  return { root, show };
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("opens duplicate titles by ID, keeps text literal and returns focus to the clicked row", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first, second, untitled]);
  await show();
  const button = root.at("li", 1).at("button");
  expect(root.find("li")).toHaveLength(3);
  expect(root.at("strong", 2).textContent).toBe("Untitled article");
  const literal = "<img src=x>\n" + title;
  read.mockResolvedValueOnce({ text: literal });
  await button.onclick();
  expect(read).toHaveBeenCalledWith(db, binding, second.id);
  expect(root.at("h2").focus).toHaveBeenCalled();
  const body = root.at("div", 2);
  expect(body.textContent).toBe(literal);
  expect(body.hidden).toBe(false);
  expect(body.tabIndex).toBe(0);
  expect(body.setAttribute).toHaveBeenCalledWith("role", "region");
  expect(body.setAttribute).toHaveBeenCalledWith("aria-label", "Article text");
  expect(body.setAttribute).not.toHaveBeenCalledWith(
    "aria-live",
    expect.anything(),
  );
  const size = root.at("button", 1);
  expect(size.textContent).toBe("Large type");
  expect(size.hidden).toBe(false);
  expect(position).toHaveBeenCalledWith(body, "position-key", size);
  expect(root.at("div", 1).textContent).toBe("");
  await root.at("button").onclick();
  expect(close).toHaveBeenCalledOnce();
  expect(button.focus).toHaveBeenCalled();
  read.mockResolvedValueOnce({ text: "" });
  await root.at("li").at("button").onclick();
  expect(root.at("div", 2).textContent).toBe("");
  expect(root.at("small").textContent).toBe(first.url);
});

it("shows no unconfirmed rows and handles missing or unreadable local checkpoints", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([]);
  await show();
  expect(root.find("li")).toHaveLength(0);
  list.mockRejectedValueOnce(Error());
  await show();
  expect(root.at("p", 1).textContent).toContain("unavailable");
  list.mockResolvedValueOnce([untitled]);
  await show();
  read.mockResolvedValueOnce({ text: undefined });
  await root.at("li").at("button").onclick();
  expect(root.at("div", 1).textContent).toContain("unavailable");
});

it("announces a read failure after focusing the article heading", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first]);
  await show();
  read.mockRejectedValueOnce(Error());
  const opening = root.at("li").at("button").onclick();
  const notice = root.at("div", 1);
  expect(root.at("h2").focus).toHaveBeenCalledOnce();
  expect(notice.setAttribute).toHaveBeenCalledWith("role", "status");
  expect(notice.textContent).toBe("Opening article…");
  await opening;
  expect(notice.textContent).toContain("unavailable");
  expect(root.at("div", 2).hidden).toBe(true);
  expect(root.at("button", 1).hidden).toBe(true);
});

it("ignores late list and body reads after switching or leaving the selection", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first]);
  const stale = show();
  root.replaceChildren();
  await stale;
  expect(root.children).toEqual([]);
  list.mockResolvedValueOnce([second]);
  await show();
  read.mockResolvedValueOnce({ text: "old account" });
  const late = root.at("li").at("button").onclick();
  const body = root.at("div", 2);
  root.replaceChildren();
  await late;
  expect(body.textContent).not.toContain("old account");
  expect(root.children).toEqual([]);
});

it("ignores late errors after leaving the library", async () => {
  const { root, show } = setup();
  list.mockRejectedValueOnce(Error());
  const early = show();
  const status = root.at("p", 1);
  root.replaceChildren();
  await early;
  expect(status.textContent).not.toContain("unavailable");
  list.mockResolvedValueOnce([first]);
  await show();
  read.mockRejectedValueOnce(Error());
  const late = root.at("li").at("button").onclick();
  const notice = root.at("div", 1);
  await root.at("button").onclick();
  await late;
  expect(notice.textContent).toBe("Opening article…");
});

it("adds newly verified rows without replacing an open article or its return focus", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first]);
  const refresh = await show();
  const original = root.at("li").at("button");
  read.mockResolvedValueOnce({ text: savedBody });
  await original.onclick();
  const heading = root.at("h2");
  list.mockResolvedValueOnce([first, second]);
  await refresh();
  expect(root.at("h2")).toBe(heading);
  expect(root.at("div", 2).textContent).toBe(savedBody);
  await root.at("button").onclick();
  expect(root.at("li").at("button")).toBe(original);
  expect(original.focus).toHaveBeenCalledOnce();
  expect(root.find("li")).toHaveLength(2);
});

const submitQuery = (root: Control, value: string) => {
  root.at("input").value = value;
  return root.at("form").onsubmit({ preventDefault() {} });
};

const snapshot = (
  matches: string[],
  summaries: { id: string; title: string | null; url: string | null }[] = [
    first,
    second,
  ],
) => ({
  matches,
  summaries,
});

const delaySearch = () => {
  let resolve!: (result: ReturnType<typeof snapshot>) => void;
  search.mockReturnValueOnce(
    new Promise<ReturnType<typeof snapshot>>((done) => {
      resolve = done;
    }),
  );
  return resolve;
};

it("hides obsolete rows synchronously and uses visible Back focus after refresh", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first, second]);
  const refresh = await show();
  const input = root.at("input");
  const row = root.at("li");
  const button = row.at("button");
  search.mockResolvedValueOnce(snapshot([first.id]));
  await submitQuery(root, "first");
  const resolve = delaySearch();
  const next = submitQuery(root, "second");
  expect(row.hidden).toBe(true);
  await button.onclick();
  expect(read).not.toHaveBeenCalled();
  resolve(snapshot([first.id]));
  await next;
  search.mockRejectedValueOnce(Error());
  const background = refresh();
  expect(row.hidden).toBe(false);
  read.mockResolvedValueOnce({ text: savedBody });
  await button.onclick();
  await background;
  await root.at("button").onclick();
  expect(row.hidden).toBe(true);
  expect(input.focus).toHaveBeenCalledOnce();
  expect(button.focus).not.toHaveBeenCalled();
});

it("renders newly downloaded IDs from the queried snapshot without refreshing the old list", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first]);
  await show();
  search.mockResolvedValueOnce(snapshot([second.id]));
  await submitQuery(root, "new");
  expect(list).toHaveBeenCalledOnce();
  expect(root.find("li").map((row) => row.hidden)).toEqual([true, false]);
  expect(root.at("p").textContent).toBe("1 matching article.");
  const button = root.at("li", 1).at("button");
  read.mockResolvedValueOnce({ text: "Newly downloaded body" });
  await button.onclick();
  expect(read).toHaveBeenCalledWith(db, binding, second.id);
  await root.at("button").onclick();
  expect(button.focus).toHaveBeenCalledOnce();
});

it("filters IDs, clears invalid searches and fences obsolete results", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first, second]);
  const refresh = await show();
  const submit = (value: string) => submitQuery(root, value);
  const hidden = () => root.find("li").map((row) => row.hidden);
  search.mockResolvedValueOnce(snapshot([second.id]));
  await submit("title");
  expect(hidden()).toEqual([true, false]);
  expect(root.at("p").textContent).toBe("1 matching article.");
  search.mockResolvedValueOnce(undefined);
  await submit('"');
  expect(hidden()).toEqual([true, true]);
  expect(root.at("p").textContent).toContain("Invalid search");
  search.mockResolvedValueOnce(snapshot([]));
  await submit("no match");
  expect(root.at("p").textContent).toContain("No matching");
  await root.at("button", 1).onclick();
  expect(hidden()).toEqual([false, false]);
  const resolve = delaySearch();
  const obsolete = submit("old");
  search.mockResolvedValueOnce(snapshot([first.id]));
  await submit("new");
  resolve(snapshot([second.id]));
  await obsolete;
  expect(hidden()).toEqual([false, true]);
  search.mockResolvedValueOnce(
    snapshot([first.id, untitled.id], [first, second, untitled]),
  );
  await refresh();
  expect(hidden()).toEqual([false, true, false]);
  search.mockRejectedValueOnce(Error());
  await submit("failed");
  expect(root.at("p").textContent).toContain("unavailable");
  search.mockResolvedValueOnce(snapshot([first.id]));
  const stale = submit("stale");
  root.replaceChildren();
  await stale;
  expect(root.children).toEqual([]);
});

it("orders existing rows, counts the library, and places new search summaries in the active order", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first, second, untitled]);
  const refresh = await show();
  const original = root.find("li");
  const select = root.at("select");
  const count = root.at("p", 2);
  expect(count.textContent).toBe("3 confirmed articles.");
  const focused = root.at("li").at("button");
  Object.assign(document, { activeElement: focused });
  select.value = "recent";
  select.onchange();
  expect(root.find("li")).toEqual([...original].reverse());
  expect(focused.focus).toHaveBeenCalledOnce();
  select.value = "title";
  titleOrder.mockReturnValueOnce(Uint32Array.of(0, 1, 2));
  select.onchange();
  expect(root.find("li")).toEqual(original);
  const added = { id: "added", title: "Alpha", url: null };
  titleOrder.mockReturnValue(Uint32Array.of(3, 0, 1, 2));
  const form = root.at("form");
  root.at("input").value = "alpha";
  search.mockResolvedValueOnce({
    summaries: [first, second, untitled, added],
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
    matches: [added.id],
  });
  await refresh();
  expect(root.find("li").slice(1)).toEqual(original);
  select.value = "recorded";
  select.onchange();
  expect(root.find("li").slice(0, 3)).toEqual(original);
});
