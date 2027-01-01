import { afterEach, expect, it, vi } from "vitest";
import { readActivePage } from "./extension-page";

afterEach(() => vi.unstubAllGlobals());
const emittedText = "😀again\nand \nagain ";
type Point = {
  node: ReturnType<typeof element> | ReturnType<typeof text>;
  offset: number;
};

class FixtureElement {
  constructor(
    readonly positions: number[],
    readonly excluded: boolean,
    readonly visible: boolean,
  ) {}
  childNodes = { item: () => null };
  readonly localName = "div";
  matches = () => false;
  closest = () => (this.excluded ? {} : null);
  checkVisibility = () => this.visible;
}
const element = (positions: number[], excluded = false, visible = true) =>
  new FixtureElement(positions, excluded, visible);
const text = (
  textContent: string,
  first: number,
  parentElement: ReturnType<typeof element>,
) => ({
  textContent,
  nodeType: 3,
  parentElement,
  positions: Array.from(
    { length: textContent.length + 1 },
    (_, i) => first + i,
  ),
});

const source = (passage = "again ") => {
  const root = element([0, 15, 30, 10000]);
  const paragraph = element([31, 50, 70, 9999]);
  const excluded = element([51, 60], true);
  const outside = element([-10, -1]);
  const first = text("😀again", 1, root);
  const hidden = text("hidden", 16, element([], false, false));
  const pad = text(" ", 25, root);
  const middle = text("and ", 32, paragraph);
  const secret = text("secret", 52, excluded);
  const last = text(passage, 71, paragraph);
  const nodes = [first, hidden, pad, middle, secret, last];
  const members = new Set<unknown>([root, paragraph, excluded, ...nodes]);
  Object.assign(root, { contains: (node: unknown) => members.has(node) });
  vi.stubGlobal("Element", FixtureElement);
  vi.stubGlobal("getComputedStyle", () => ({
    userSelect: "auto",
    display: "block",
  }));
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.stubGlobal("location", new URL("https://example.org/"));
  vi.stubGlobal("document", {
    title: "   A reading guide   ",
    querySelector: () => null,
    body: root,
    createRange: () => ({
      selectNodeContents: () => {},
      getClientRects: () => [1],
    }),
    createTreeWalker: () => {
      const iterator = nodes.values();
      return { nextNode: () => iterator.next().value };
    },
  });
  return {
    first,
    pad,
    hidden,
    middle,
    last,
    paragraph,
    outside,
    secret,
    excluded,
  };
};

const select = (anchor: Point, focus: Point, rangeCount = 1) => {
  const position = ({ node, offset }: Point) => node.positions[offset] ?? NaN;
  const [start, end] =
    position(anchor) <= position(focus) ? [anchor, focus] : [focus, anchor];
  const range = {
    collapsed: position(start) === position(end),
    startContainer: start.node,
    startOffset: start.offset,
    endContainer: end.node,
    endOffset: end.offset,
    comparePoint: (node: Point["node"], offset: number) => {
      const p = position({ node, offset });
      if (p < position(start)) return -1;
      return Number(p > position(end));
    },
  };
  vi.stubGlobal("window", {
    getSelection: () => ({
      anchorNode: anchor.node,
      focusNode: focus.node,
      rangeCount,
      getRangeAt: () => range,
    }),
  });
  return readActivePage();
};

it("preserves the selected occurrence, Unicode offsets and emitted node separators", () => {
  const { first, middle, last, paragraph } = source();
  expect(select({ node: last, offset: 5 }, { node: last, offset: 0 })).toEqual({
    title: "A reading guide",
    url: location.href,
    text: emittedText,
    selections: [{ quote: "again", range: ["12", "17"] }],
  });
  expect(
    select({ node: first, offset: 0 }, { node: middle, offset: 2 }),
  ).toMatchObject({
    selections: [{ quote: "😀again\nan", range: ["0", "9"] }],
  });
  expect(
    select({ node: paragraph, offset: 3 }, { node: paragraph, offset: 0 }),
  ).toMatchObject({
    selections: [{ quote: "and \nagain ", range: ["7", "18"] }],
  });
  expect(
    select({ node: paragraph, offset: 2 }, { node: last, offset: 3 }),
  ).toMatchObject({
    selections: [{ quote: "aga", range: ["12", "15"] }],
  });
});

it("omits ambiguous, private, empty or split-scalar extents while saving the page", () => {
  const { first, last, outside, secret, excluded } = source();
  const start = { node: first, offset: 0 };
  const end = { node: last, offset: 5 };
  const unselected = { text: emittedText, selections: [] };
  for (const point of [
    { node: first, offset: 1 },
    { node: outside, offset: 0 },
    { node: secret, offset: 1 },
    { node: excluded, offset: 0 },
  ])
    expect(select(point, end)).toMatchObject(unselected);
  expect(select(start, { node: first, offset: 1 })).toMatchObject(unselected);
  expect(select(start, end, 2)).toMatchObject(unselected);
  expect(select(end, end)).toMatchObject(unselected);
  expect(select(end, { node: last, offset: 6 })).toMatchObject(unselected);
  vi.stubGlobal("window", { getSelection: () => null });
  expect(readActivePage()).toMatchObject(unselected);
});

it("maps either endpoint on a visible omitted space to the nearest selected text", () => {
  const { first, pad, hidden, middle, secret, outside } = source();
  expect(
    select({ node: pad, offset: 1 }, { node: middle, offset: 3 }),
  ).toMatchObject({
    selections: [{ quote: "and", range: ["7", "10"] }],
  });
  expect(
    select({ node: first, offset: 2 }, { node: pad, offset: 0 }),
  ).toMatchObject({
    selections: [{ quote: "again", range: ["1", "6"] }],
  });
  expect(
    select({ node: pad, offset: 0 }, { node: pad, offset: 1 }),
  ).toMatchObject({ selections: [] });
  for (const omitted of [hidden, secret, text(" ", -5, outside)]) {
    omitted.textContent = " ";
    expect(
      select({ node: omitted, offset: 1 }, { node: middle, offset: 3 }),
    ).toMatchObject({ selections: [] });
  }
});

it("saves the visible passage when a named form shadows the document title", () => {
  const { last } = source();
  const form = Object.assign(element([]), {
    textContent: "private form",
    trim: vi.fn(() => "private form"),
  });
  Object.defineProperty(document, "title", { value: form });
  expect(
    select({ node: last, offset: 0 }, { node: last, offset: 5 }),
  ).toMatchObject({
    title: "",
    text: emittedText,
    selections: [{ quote: "again", range: ["12", "17"] }],
  });
  expect(form.trim).not.toHaveBeenCalled();
});

it.each([
  ["ul", ""],
  ["section", undefined],
] as const)(
  "checks the immediate %s parent before certifying a literal line feed under a slot marker",
  (tag, expected) => {
    const { paragraph, last } = source("pay\nnow");
    const parent = Object.assign(element([]), {
      matches: (selector: string) => selector.split(",").includes(tag),
    });
    Object.assign(paragraph, {
      parentElement: parent,
      matches: (selector: string) => selector === "[slot]",
    });
    vi.stubGlobal("HTMLElement", FixtureElement);
    const saved = select({ node: last, offset: 0 }, { node: last, offset: 7 });
    if (saved === "reader") throw new Error("Expected a captured page");
    expect(saved.selections[0]?.quote).toBe("pay\nnow");
    expect(saved.passageJoins).toBe(expected);
  },
);

it("bounds the quote by Unicode scalars", () => {
  const passage = "😀".repeat(4096);
  const { last } = source(passage + "x");
  const start = { node: last, offset: 0 };
  expect(select(start, { node: last, offset: passage.length })).toMatchObject({
    selections: [{ quote: passage, range: ["12", "4108"] }],
  });
  expect(
    select(start, { node: last, offset: passage.length + 1 }),
  ).toMatchObject({ selections: [] });
});

it("rejects document-wide editing before traversing text or its selection", () => {
  vi.stubGlobal("document", { designMode: "on" });
  expect(readActivePage).toThrow("Editable document");
});

it.each([
  "html[data-openpaper-reader]",
  "#session-library ~ template#library-controls",
])("refuses a reader identified by %s before reading any content", (marker) => {
  const getSelection = vi.fn();
  const createTreeWalker = vi.fn(() => ({ nextNode: () => null }));
  vi.stubGlobal("location", new URL("https://example.org/"));
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.stubGlobal("window", { getSelection });
  vi.stubGlobal("document", {
    querySelector: (selector: string) =>
      selector.split(", ").includes(marker) ? {} : null,
    title: "Reader",
    createTreeWalker,
  });
  expect(readActivePage()).toBe("reader");
  expect(getSelection).not.toHaveBeenCalled();
  expect(createTreeWalker).not.toHaveBeenCalled();
});
