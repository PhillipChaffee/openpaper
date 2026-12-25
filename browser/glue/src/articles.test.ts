import { afterEach, expect, it, vi } from "vitest";
import { showArticles } from "./articles";
import type { Binding } from "./confirmed";
const { list, read } = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn() }));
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
  readResources: read,
}));
const db = {} as IDBDatabase;
const binding = { local: "selected" } as Binding;
const title = "雪 😀 e\u0301";
const first = { id: "first", title, url: "https://example.invalid/雪" };
const second = { id: "second", title, url: null };
const untitled = { id: "third", title: null, url: null };

class Control {
  children: Control[] = [];
  textContent = "";
  hidden = false;
  tabIndex = -1;
  focus = vi.fn();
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
  const button = root.at("button", 1);
  expect(root.find("button")).toHaveLength(3);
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
  await root.at("button").onclick();
  expect(root.at("div", 2).textContent).toBe("");
  expect(root.at("small").textContent).toBe(first.url);
});

it("shows no unconfirmed rows and handles missing or unreadable local checkpoints", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([]);
  await show();
  expect(root.find("button")).toHaveLength(0);
  list.mockRejectedValueOnce(Error());
  await show();
  expect(root.at("p").textContent).toContain("unavailable");
  list.mockResolvedValueOnce([untitled]);
  await show();
  read.mockResolvedValueOnce({ text: undefined });
  await root.at("button").onclick();
  expect(root.at("div", 1).textContent).toContain("unavailable");
});

it("announces a read failure after focusing the article heading", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first]);
  await show();
  read.mockRejectedValueOnce(Error());
  const opening = root.at("button").onclick();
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
  const late = root.at("button").onclick();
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
  const status = root.at("p");
  root.replaceChildren();
  await early;
  expect(status.textContent).not.toContain("unavailable");
  list.mockResolvedValueOnce([first]);
  await show();
  read.mockRejectedValueOnce(Error());
  const late = root.at("button").onclick();
  const notice = root.at("div", 1);
  await root.at("button").onclick();
  await late;
  expect(notice.textContent).toBe("Opening article…");
});

it("adds newly verified rows without replacing an open article or its return focus", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first]);
  const refresh = await show();
  const original = root.at("button");
  read.mockResolvedValueOnce({ text: "Saved body" });
  await original.onclick();
  const heading = root.at("h2");
  list.mockResolvedValueOnce([first, second]);
  await refresh();
  expect(root.at("h2")).toBe(heading);
  expect(root.at("div", 2).textContent).toBe("Saved body");
  await root.at("button").onclick();
  expect(root.at("button")).toBe(original);
  expect(original.focus).toHaveBeenCalledOnce();
  expect(root.find("button")).toHaveLength(2);
});
