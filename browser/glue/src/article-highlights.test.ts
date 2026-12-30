import { afterEach, expect, it, vi } from "vitest";
import { articleHighlights } from "./article-highlights";
import type { ReadingNavigation } from "./reading-position";
import { text, store, row, add } from "./article-highlight-store-fixture";
const removalLabel = "Remove highlight";

class Control extends EventTarget {
  children: Control[] = [];
  parent?: Control;
  textContent = "";
  value = "";
  hidden = false;
  disabled = false;
  className = "";
  firstChild?: object;
  childNodes: object[] = [];
  setAttribute = vi.fn();
  focus = vi.fn();
  scrollIntoView = vi.fn();
  getBoundingClientRect = () => ({ top: 100, bottom: 500 });
  style = { setProperty: vi.fn() };
  constructor(public tag: string) {
    super();
  }
  get isConnected(): boolean {
    return this.tag === "root" || !!this.parent?.isConnected;
  }
  append(...nodes: Control[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  after(node: Control) {
    if (!this.parent) throw Error("Detached body");
    node.parent = this.parent;
    this.parent.children.splice(
      this.parent.children.indexOf(this) + 1,
      0,
      node,
    );
  }
  replaceChildren(...nodes: Control[]) {
    for (const node of this.children) delete node.parent;
    this.children = [];
    this.append(...nodes);
  }
  get(label: string): Control {
    if (
      this.textContent === label ||
      this.className === label ||
      this.tag === label
    )
      return this;
    for (const child of this.children) {
      try {
        return child.get(label);
      } catch {
        /* Continue searching. */
      }
    }
    throw Error("Missing control: " + label);
  }
  click() {
    this.dispatchEvent(new Event("click"));
  }
}

class Plaintext {
  constructor(public data: string) {}
}

/** Mount real offline highlight storage beside the original text and its navigation.
 * @returns A live reader, native selection probe and cleanup.
 */
function setup() {
  const host = new Control("root");
  const body = new Control("body");
  const node = new Plaintext(text);
  body.firstChild = node;
  body.childNodes = [node];
  body.textContent = text;
  host.append(body);
  const range = {
    startContainer: node,
    endContainer: node,
    startOffset: 3,
    endOffset: 9,
    collapsed: false,
    getBoundingClientRect: () => ({ top: 200, bottom: 250 }),
  };
  const selection = {
    rangeCount: 1,
    isCollapsed: false,
    getRangeAt: () => range,
    removeAllRanges: vi.fn(),
  };
  const document = Object.assign(new EventTarget(), {
    createElement: (tag: string) => new Control(tag),
    getSelection: () => selection,
    activeElement: body,
  });
  vi.stubGlobal("document", document);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { innerHeight: 720 }),
  );
  vi.stubGlobal("Text", Plaintext);
  const navigation = {
    text,
    current: vi.fn(() => 0),
    span: vi.fn(),
    seek: vi.fn(),
  } as ReadingNavigation;
  const current = vi.fn(() => true);
  const stop = articleHighlights(body as unknown as HTMLElement, navigation, {
    host: host as unknown as HTMLElement,
    current,
    open: (guard) => {
      guard();
      return store;
    },
  });
  return { host, body, document, selection, range, navigation, current, stop };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("offers and saves an exact selection only after a deliberate click, then reopens it", async () => {
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get("No highlights yet.")).toBeDefined();
  });
  f.document.dispatchEvent(new Event("selectionchange"));
  expect(await store.read()).toEqual([]);
  f.host.get("Highlight selection").click();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([
      expect.objectContaining({ start: 2, end: 8, quote: "repeat", note: "" }),
    ]);
  });
  expect(f.body.firstChild).toEqual(new Plaintext(text));
  expect(f.navigation.seek).not.toHaveBeenCalled();
  f.stop();
  const fresh = setup();
  await vi.waitFor(() => {
    expect(fresh.host.get("repeat")).toBeDefined();
  });
  fresh.host.get("Jump to passage").click();
  expect(fresh.navigation.seek).toHaveBeenCalledWith(2);
  fresh.stop();
});

it("retains exact edited notes and cancels a removal until confirmed", async () => {
  await store.change(add);
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get("Edit note")).toBeDefined();
  });
  f.host.get("Edit note").click();
  const input = f.host.get("textarea");
  input.value = "<em>literal</em> 😀\nאב";
  input.dispatchEvent(new Event("input"));
  f.host.get("Save note").click();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([
      { ...row, revision: 2, note: input.value },
    ]);
  });
  await vi.waitFor(() => {
    expect(f.host.get(removalLabel)).toBeDefined();
  });
  f.host.get(removalLabel).click();
  f.host.get("Cancel").click();
  expect(await store.read()).toHaveLength(1);
  f.host.get(removalLabel).click();
  f.host.get("Confirm removal").click();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([]);
  });
  expect(f.navigation.seek).not.toHaveBeenCalled();
  f.stop();
});
