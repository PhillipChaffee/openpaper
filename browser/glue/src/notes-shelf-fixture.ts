import { afterEach, vi } from "vitest";
import type { Binding } from "./confirmed";
import {
  searchNotesInWorker,
  type NotePage,
  type NoteRow,
} from "./notes-library-client";
import { notesShelf, type NotesPassageRequest } from "./notes-shelf";

vi.mock("./notes-library-client", () => ({ searchNotesInWorker: vi.fn() }));
const search = vi.mocked(searchNotesInWorker);

class Node {
  children: Node[] = [];
  parent: Node | undefined;
  attributes = new Map<string, string>();
  textContent = "";
  className = "";
  value = "";
  hidden = false;
  disabled = false;
  onclick: () => void | Promise<void> = () => {};
  onblur: (() => void) | null = null;
  onsubmit: (event: { preventDefault: () => void }) => void | Promise<void> =
    () => {};
  focus = vi.fn(() => {
    if (doc.activeElement !== this) doc.activeElement?.onblur?.();
    doc.activeElement = this;
  });
  scrollIntoView = vi.fn();
  getBoundingClientRect = () => ({
    left: 10,
    right: 110,
    top: 230,
    bottom: 274,
  });
  constructor(readonly tag: string) {}
  get isConnected(): boolean {
    return this.tag === "root" || !!this.parent?.isConnected;
  }
  get innerHTML(): never {
    throw Error("Markup access");
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  append(...nodes: Node[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Node[]) {
    for (const old of this.children) old.parent = undefined;
    this.children = [];
    this.append(...nodes);
  }
  find(tag: string): Node[] {
    return [
      ...(this.tag === tag ? [this] : []),
      ...this.children.flatMap((node) => node.find(tag)),
    ];
  }
}

const doc = {
  createElement: (tag: string) => new Node(tag),
  activeElement: null as Node | null,
  elementFromPoint: vi.fn<() => Node | null>(),
};

const binding = { local: "selected" } as Binding;
const first: NoteRow = {
  ref: { item: "first-id", generation: 1, digest: "secret-digest" },
  title: "<img src=x>",
  highlight: {
    id: "secret-id",
    revision: 1,
    start: 0,
    end: 1,
    quote: "<script>alert('private')</script>",
    note: "<b>private note</b>",
  },
};
const second: NoteRow = {
  ...first,
  highlight: {
    ...first.highlight,
    id: "other-id",
    note: "",
    quote: "Second quote",
  },
};
const another: NoteRow = {
  ...first,
  ref: { ...first.ref, generation: first.ref.generation + 1 },
};

const page = (
  rows: NoteRow[] = [first],
  more = false,
  partial = false,
): NotePage => ({ rows, more, partial });

/** Mount a single removable shelf and capture its dedicated worker requests.
 * @returns The shelf, probes of its actual controls and a selectable owner.
 */
function setup() {
  vi.stubGlobal("document", doc);
  doc.activeElement = null;
  doc.elementFromPoint.mockImplementation(() => doc.activeElement);
  const viewport = { scrollX: 0, scrollY: 0, scrollTo: vi.fn() };
  vi.stubGlobal("window", viewport);
  const root = new Node("root");
  const current = vi.fn(() => true);
  const openPassage =
    vi.fn<(request: NotesPassageRequest) => Promise<boolean>>();
  const shelf = notesShelf({
    database: "reader",
    binding,
    current,
    openPassage,
  });
  const element = shelf.element as unknown as Node;
  root.append(element);
  const button = (text: string) => {
    const node = element
      .find("button")
      .find((item) => item.textContent === text);
    if (!node) throw Error("Missing button " + text);
    return node;
  };
  const find = (tag: string) => {
    const node = element.find(tag)[0];
    if (!node) throw Error("Missing " + tag);
    return node;
  };
  const submit = async (query: string) => {
    find("input").value = query;
    await find("form").onsubmit({ preventDefault: vi.fn() });
  };
  const hits = () =>
    element
      .find("button")
      .filter((node) => node.textContent === "Open passage");
  const status = () =>
    element.find("p").find((node) => node.attributes.get("role") === "status")
      ?.textContent;
  return {
    shelf,
    viewport,
    element,
    root,
    current,
    openPassage,
    button,
    find,
    submit,
    hits,
    status,
  };
}

/** Hold the worker reply until the test explicitly releases it.
 * @returns Deferred result for one specific worker call.
 */
function deferred() {
  let resolve!: (value: NotePage | undefined) => void;
  let reject!: (error: Error) => void;
  search.mockReturnValueOnce(
    new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    }),
  );
  return { resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

export { another, binding, deferred, doc, first, page, search, second, setup };
