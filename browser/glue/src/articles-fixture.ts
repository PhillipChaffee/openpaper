import { afterEach, vi } from "vitest";
import { showArticles } from "./articles";
import type { Binding } from "./confirmed";
import type { ArticleSnapshot, ArticleSummary } from "./resources";
import type { FavoriteControls } from "./favorite-controls";
import type { PositionReader } from "./reading-position-prompt";
const { list, read, search, titleOrder } = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(),
  search: vi.fn(),
  titleOrder: vi.fn(),
}));
const { position, close, identity } = vi.hoisted(() => ({
  position: vi.fn<typeof import("./reading-position").bindReadingPosition>(),
  identity: vi.fn((): Promise<{ key: string; digest: string } | undefined> =>
    Promise.resolve({ key: "position-key", digest: "test-digest" }),
  ),
  close: vi.fn(),
}));
vi.mock("./reading-position", () => ({
  positionIdentity: identity,
  bindReadingPosition: position,
}));
vi.mock("./resources", () => ({
  listResourceSnapshot: list,
  titleOrder,
  displayTitle: (title: string | null) => title ?? "Untitled article",
  readResources: read,
}));
vi.mock("./article-search-client", () => ({ searchInWorker: search }));
const db = {} as IDBDatabase;
const binding = { local: "selected" } as Binding;
const title = "雪 😀 e\u0301";
const savedBody = "Saved body";
const inbox = { lifecycle: "Inbox" as const, generation: 1, folder: null };
const first = {
  id: "first",
  title,
  url: "https://example.invalid/雪",
  ...inbox,
  wordCount: 2,
};
const second = { id: "second", title, url: null, ...inbox, wordCount: 3 };
const untitled = {
  id: "third",
  title: null,
  url: null,
  ...inbox,
  wordCount: 0,
};

const librarySnapshot = (
  summaries: ArticleSummary[],
  folders: string[] = [],
): ArticleSnapshot => ({ summaries, folders });

class Control {
  children: Control[] = [];
  textContent = "";
  value = "";
  oninput: () => Promise<void> | void = () => {};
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
  scrollIntoView = vi.fn();
  constructor(public tag: string) {}
  get isConnected(): boolean {
    return this.tag === "root" || !!this.parent?.isConnected;
  }
  setAttribute = vi.fn();
  append(...nodes: Control[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  insertBefore(node: Control, before: Control | null) {
    const previous = this.children.indexOf(node);
    if (previous >= 0) this.children.splice(previous, 1);
    const index = before ? this.children.indexOf(before) : this.children.length;
    this.children.splice(index, 0, node);
    node.parent = this;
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
const setup = (
  root = new Control("root"),
  replica = binding,
  favorites?: FavoriteControls,
) => {
  position.mockReturnValue(close);
  vi.stubGlobal("document", {
    createElement: (tag: string) => new Control(tag),
  });
  vi.stubGlobal("HTMLElement", Control);
  const show = (positions?: PositionReader) =>
    showArticles(root as unknown as HTMLElement, db, {
      binding: replica,
      favorites,
      positions,
    });
  return { root, show };
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

export {
  binding,
  close,
  Control,
  db,
  first,
  identity,
  list,
  librarySnapshot,
  position,
  read,
  savedBody,
  search,
  second,
  setup,
  title,
  titleOrder,
  untitled,
};
