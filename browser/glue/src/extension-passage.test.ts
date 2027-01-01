import { readActivePage } from "./extension-page";
import { afterEach, expect, it, vi } from "vitest";
import { selectSavedPassage } from "./extension-passage";

const target = {
  url: "https://example.test/story",
  length: 12,
  blob: "0".repeat(64),
  start: 1,
  end: 4,
};

const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
const hash = async (bytes: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await originalDigest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
const restore = async (value: Parameters<typeof selectSavedPassage>[0]) => {
  const address =
    (globalThis as Partial<typeof globalThis>).location?.href ?? target.url;
  return selectSavedPassage(value, {
    addressHash: await hash(new TextEncoder().encode(address)),
    timeOrigin: performance.timeOrigin,
    entryId: null,
  });
};

afterEach(() => vi.unstubAllGlobals());

it("declines an unavailable document without disclosing page material", async () => {
  await expect(restore(target)).resolves.toBe(false);
});

it("declines a private reader before traversing its contents", async () => {
  const createTreeWalker = vi.fn();
  vi.stubGlobal("location", new URL(target.url));
  const window = new EventTarget();
  vi.stubGlobal("window", Object.assign(window, { top: window }));
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      visibilityState: "visible",
      querySelector: () => ({}),
      createTreeWalker,
    }),
  );
  await expect(restore(target)).resolves.toBe(false);
  expect(createTreeWalker).not.toHaveBeenCalled();
});

class FixtureElement {
  readonly clientWidth = 200;
  readonly clientHeight = 100;
  readonly clientLeft = 0;
  readonly clientTop = 0;
  parentElement: FixtureElement | null = null;
  getBoundingClientRect = () => ({ top: 0, left: 0 });
  scrollBy = vi.fn();
  constructor(
    readonly excluded = false,
    readonly visible = true,
    readonly localName = "span",
  ) {}
  matches = (selector: string) => selector.split(",").includes(this.localName);
  closest = () => (this.excluded ? this : null);
  checkVisibility = () => this.visible;
}

const part = (textContent: string, parentElement: FixtureElement) => ({
  textContent,
  parentElement,
});

const children = (parent: FixtureElement, ...nodes: object[]) => {
  for (const [i, node] of nodes.entries())
    Object.assign(node, {
      parentElement: parent,
      previousSibling: nodes[i - 1] ?? null,
      nextSibling: nodes[i + 1] ?? null,
    });
};
const fixtureRange = () => ({
  selectNodeContents: vi.fn(),
  getClientRects: () => [
    { top: 150, bottom: 160, left: 0, right: 10, width: 10, height: 10 },
  ],
  setStart(node: unknown, offset: number) {
    Object.assign(this, { startContainer: node, startOffset: offset });
  },
  setEnd(node: unknown, offset: number) {
    Object.assign(this, { endContainer: node, endOffset: offset });
  },
});
const articleFixture = () => {
  const root = new FixtureElement(false, true, "article");
  const inline = new FixtureElement();
  inline.parentElement = root;
  const first = part("😀 again", root);
  const second = part("again ", inline);
  const privateNode = {
    parentElement: new FixtureElement(true),
    get textContent(): never {
      throw new Error("Private node was read");
    },
  };
  const hidden = part("Invisible", new FixtureElement(false, false));
  const nodes = [first, inline, second, privateNode, hidden];
  children(
    root,
    first,
    inline,
    privateNode.parentElement,
    hidden.parentElement,
  );
  children(inline, second);
  const selection = {
    rangeCount: 0,
    setBaseAndExtent: vi.fn(),
    getRangeAt: vi.fn(),
  };
  const window = Object.assign(new EventTarget(), {
    getSelection: () => selection,
  });
  vi.stubGlobal("window", Object.assign(window, { top: window }));
  vi.stubGlobal("Element", FixtureElement);
  vi.stubGlobal("Node", { TEXT_NODE: 3 });
  vi.stubGlobal("getComputedStyle", (element: FixtureElement) => ({
    userSelect: "auto",
    float: "none",
    position: "static",
    display: ["article", "p"].includes(element.localName) ? "block" : "inline",
  }));
  vi.stubGlobal("NodeFilter", { SHOW_ELEMENT: 1, SHOW_TEXT: 4 });
  vi.stubGlobal("location", new URL(target.url + "?view=3#part"));
  const document = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    body: root,
    title: "A synthetic article",
    scrollingElement: root,
    querySelector: () => null,
    createRange: fixtureRange,
    createTreeWalker: (_root: unknown, mask: number) => {
      const walker = nodes
        .filter((node) => mask !== 4 || !(node instanceof FixtureElement))
        .values();
      return { nextNode: () => walker.next().value };
    },
  });
  vi.stubGlobal("document", document);
  return { root, first, second, inline, nodes, selection, document };
};

const savedRange = async (start: number, end: number) => {
  const capture = readActivePage();
  if (capture === "reader") throw new Error("Expected an article fixture");
  const bytes = new TextEncoder().encode(capture.text);
  return {
    ...target,
    start,
    end,
    length: bytes.length,
    blob: await hash(bytes),
  };
};

it.each([
  ["p", "one", "p"],
  ["span", "one", "t"],
  ["p", "one\nmore", undefined],
] as const)("checks %s branches around %j", async (tag, left, expected) => {
  const { root, first, second, selection } = articleFixture();
  const a = new FixtureElement(false, true, tag);
  const b = new FixtureElement(false, true, tag);
  children(root, a, b);
  children(a, first);
  children(b, second);
  first.textContent = left;
  Object.assign(root, { contains: () => true });
  selection.rangeCount = 1;
  selection.getRangeAt.mockReturnValue({
    startContainer: first,
    startOffset: 0,
    endContainer: second,
    endOffset: 5,
  });
  const saved = readActivePage();
  if (saved === "reader") throw new Error("Expected a source page");
  expect(saved.passageJoins).toBe(expected);
  const target = await savedRange(0, left.length + 6);
  await expect(restore(target)).resolves.toBe(false);
  await expect(
    restore({ ...target, joins: expected ?? "p" }),
  ).resolves.toBe(expected !== undefined);
});

it("maps the second occurrence to the captured node and scrolls it into view", async () => {
  const { second, inline, selection } = articleFixture();
  const verified = await savedRange(9, 14);
  await expect(restore(verified)).resolves.toBe(true);
  expect(selection.setBaseAndExtent).toHaveBeenCalledWith(second, 0, second, 5);
  expect(inline.scrollBy).toHaveBeenCalledWith({
    top: 105,
    left: 0,
    behavior: "instant",
  });
});

it("traverses a rendered single space while capturing only the projected separator", async () => {
  const { root, inline, first, second, selection, nodes } = articleFixture();
  const preceding = new FixtureElement();
  first.parentElement = preceding;
  const space = {
    ...part(" ", root),
    nodeType: 3,
    get nodeValue(): string {
      return this.textContent;
    },
    previousSibling: preceding,
    nextSibling: inline,
  };
  children(root, preceding, space, inline);
  children(preceding, first);
  nodes.splice(0, 1, preceding, first, space);
  Object.assign(root, { contains: () => true });
  selection.rangeCount = 1;
  selection.getRangeAt.mockReturnValue({
    startContainer: first,
    startOffset: 0,
    endContainer: second,
    endOffset: 5,
  });
  const saved = readActivePage();
  if (saved === "reader") throw new Error("Expected a source page");
  expect(saved.passageJoins).toBe("s");
  const verified = { ...(await savedRange(0, 14)), joins: "s" };
  await expect(restore(verified)).resolves.toBe(true);
  expect(selection.setBaseAndExtent).toHaveBeenCalledWith(first, 0, second, 5);
  space.textContent = "\t";
  await expect(restore(verified)).resolves.toBe(false);
  expect(selection.setBaseAndExtent).toHaveBeenCalledTimes(1);
});

it("compares both source identifiers and refuses invalid endpoints without modifying the selection", async () => {
  const { selection } = articleFixture();
  const verified = await savedRange(9, 14);
  for (const partial of [
    { start: 1, end: 2 },
    { start: 8, end: 9 },
    { start: -1 },
    { end: Infinity },
    { end: 9 },
    { end: 16 },
    { url: target.url + "-changed" },
    { length: 0 },
    { blob: target.blob },
  ]) {
    await expect(restore({ ...verified, ...partial })).resolves.toBe(false);
  }
  expect(selection.setBaseAndExtent).not.toHaveBeenCalled();
});

it("declines newly hidden contents across the verified selection after hashing", async () => {
  const { root, first, inline, selection, nodes } = articleFixture();
  const verified = { ...(await savedRange(3, 14)), joins: "t" };
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const spy = vi
    .spyOn(crypto.subtle, "digest")
    .mockImplementation(async (...args) => {
      const value = await digest(...args);
      if (new TextDecoder().decode(args[1]) !== location.href) {
        const hidden = new FixtureElement(false, false);
        nodes.splice(1, 0, hidden);
        children(root, first, hidden, inline);
      }
      return value;
    });
  try {
    await expect(restore(verified)).resolves.toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(selection.setBaseAndExtent).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it.each([
  "https://reader:credential@example.test/story",
  "file:///story",
  "https://other.test/story",
])(
  "rejects ineligible document address %s before reading any text",
  async (address) => {
    const { document } = articleFixture();
    vi.stubGlobal("location", new URL(address));
    const walk = vi.spyOn(document, "createTreeWalker");
    await expect(restore(target)).resolves.toBe(false);
    expect(walk).not.toHaveBeenCalled();
  },
);

it("skips a subframe even when it displays the exact saved address", async () => {
  const { document } = articleFixture();
  vi.stubGlobal("window", { top: {} });
  const walk = vi.spyOn(document, "createTreeWalker");
  await expect(restore(target)).resolves.toBe(false);
  expect(walk).not.toHaveBeenCalled();
});

it("preserves the native range through a transient visibility change during hashing", async () => {
  const { document, selection } = articleFixture();
  const saved = await savedRange(0, 2);
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const spy = vi
    .spyOn(crypto.subtle, "digest")
    .mockImplementation(async (...args) => {
      const hash = await digest(...args);
      document.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      document.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      return hash;
    });
  try {
    await expect(restore(saved)).resolves.toBe(false);
    expect(selection.setBaseAndExtent).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});
