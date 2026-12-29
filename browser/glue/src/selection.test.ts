import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureSelection } from "./selection";

type Item = {
  nodeType: number;
  data: string;
  length: number;
  parentNode: Item | null;
  childNodes: Item[];
  contains: (item: Item) => boolean;
};
type Point = [Item, number];
const noMappedText = "No mapped text";

/**
 * Build the node relationships used by the adapter.
 * @param type - Element, text or comment node type.
 * @param data - Decoded text for a character data node.
 * @param children - Child nodes in source order.
 * @returns A node for exercising DOM traversal.
 */
function item(type: number, data: string, ...children: Item[]): Item {
  const node: Item = {
    nodeType: type,
    data,
    length: data.length,
    parentNode: null,
    childNodes: children,
    contains: (candidate) =>
      candidate === node || children.some((child) => child.contains(candidate)),
  };
  for (const child of children) child.parentNode = node;
  return node;
}

beforeEach(() => {
  vi.stubGlobal("Node", { TEXT_NODE: 3 });
  vi.stubGlobal("NodeFilter", {
    SHOW_TEXT: 4,
    FILTER_ACCEPT: 1,
    FILTER_SKIP: 3,
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Model the characters included between two ordered DOM points.
 * @param texts - Text nodes in document order.
 * @param pointOrder - Document order of one boundary.
 * @param extent - Points bounding the selection.
 * @returns The selected text, without canonical separators.
 */
function selectedText(
  texts: Item[],
  pointOrder: (point: Point) => number,
  extent: [Point, Point],
): string {
  const left = pointOrder(extent[0]);
  const right = pointOrder(extent[1]);
  return texts
    .map((node) => {
      const start = pointOrder([node, 0]);
      return node.data.slice(
        Math.max(0, left - start),
        Math.max(0, right - start),
      );
    })
    .join("");
}

/**
 * Model the text walker for this document.
 * @param root - Fixture document element.
 * @param texts - Text nodes in DOM order.
 * @returns Minimal document for the adapter.
 */
function fixtureDocument(root: Item, texts: Item[]) {
  return {
    documentElement: root,
    createTreeWalker: (
      ancestor: Item,
      show: number,
      filter?: (node: Item) => number,
    ) => {
      expect(show).toBe(4);
      const accepted = texts.filter(
        (node) => ancestor.contains(node) && (!filter || filter(node) === 1),
      );
      return {
        currentNode: ancestor,
        nextNode() {
          const next = accepted.at(accepted.indexOf(this.currentNode) + 1);
          if (next) this.currentNode = next;
          return next ?? null;
        },
        firstChild: () => accepted.at(0) ?? null,
        lastChild: () => accepted.at(-1) ?? null,
      };
    },
  };
}

/**
 * Provide TreeWalker and Range ordering for the fixture's document tree.
 * @param root - Element serving as the captured parser root.
 * @returns A function that captures two points in the fixture.
 */
function mockSelection(root: Item) {
  const order = new Map<Item, number[]>();
  const texts: Item[] = [];
  let position = 0;

  const visit = (node: Item) => {
    const boundaries = [position++];
    if (node.nodeType === 1) {
      for (const child of node.childNodes) {
        visit(child);
        boundaries.push(position++);
      }
    } else {
      if (node.nodeType === 3) texts.push(node);
      for (let offset = 0; offset < node.length; offset++) {
        boundaries.push(position++);
      }
    }
    order.set(node, boundaries);
  };
  visit(root);
  const ownerDocument = fixtureDocument(root, texts);
  Object.assign(root, { ownerDocument });

  const pointOrder = ([node, offset]: Point) => order.get(node)?.[offset] ?? 0;
  return (from: Point, to: Point) =>
    captureSelection(
      root as unknown as Element,
      {
        startContainer: from[0],
        startOffset: from[1],
        endContainer: to[0],
        endOffset: to[1],
        commonAncestorContainer: root,
        collapsed: pointOrder(from) === pointOrder(to),
        toString: () => selectedText(texts, pointOrder, [from, to]),
        comparePoint: (node: Item, offset: number) => {
          const point = pointOrder([node, offset]);
          if (point < pointOrder(from)) return -1;
          return point > pointOrder(to) ? 1 : 0;
        },
      } as unknown as Range,
      (points) => points,
    );
}

it("passes only selected text points to the prepared revision", () => {
  const comment = item(8, "comment");
  const a = item(3, "a🙂");
  const b = item(3, "b");
  const group = item(1, "", item(1, "", item(3, "")), a, b, item(1, ""));
  const root = item(1, "", comment, group, item(8, "tail"));
  const select = mockSelection(root);

  const first = { path: [1, 1], text: "a🙂", offset: 0 };
  const last = { path: [1, 2], text: "b", offset: 1 };
  expect(JSON.parse(select([root, 0], [root, 3]))).toEqual([first, last]);
  expect(JSON.parse(select([comment, 1], [b, 0]))).toEqual([
    first,
    { ...last, offset: 0 },
  ]);
  expect(JSON.parse(select([a, 3], [root, 3]))).toEqual([
    { ...first, offset: 3 },
    last,
  ]);
  expect(JSON.parse(select([a, 1], [b, 1]))).toEqual([
    { ...first, offset: 1 },
    last,
  ]);
  expect(() => select([root, 0], [a, 0])).toThrow(noMappedText);
  expect(() => select([b, 1], [root, 3])).toThrow(noMappedText);
  expect(() => select([a, 1], [a, 1])).toThrow("Empty selection");
  const foreign = item(3, "other");
  expect(() => select([foreign, 0], [b, 1])).toThrow("outside");
  expect(() => select([a, 0], [foreign, 1])).toThrow("outside");

  group.parentNode = null;
  expect(() => select([a, 0], [b, 1])).toThrow("Detached");
});

it("preserves explicit text offsets on either side of a paragraph separator", () => {
  const a = item(3, "A");
  const bc = item(3, "BC");
  const root = item(1, "", item(1, "", a), item(1, "", bc));
  const select = mockSelection(root);
  const start = { path: [0, 0], text: "A", offset: 0 };
  const end = { path: [1, 0], text: "BC", offset: 0 };

  expect(JSON.parse(select([a, 1], [bc, 1]))).toEqual([
    { ...start, offset: 1 },
    { ...end, offset: 1 },
  ]);
  expect(JSON.parse(select([a, 0], [bc, 0]))).toEqual([start, end]);
  expect(() => select([a, 1], [bc, 0])).toThrow(noMappedText);
});

it("sends every nonempty interior text node in order with its full path", () => {
  const first = item(3, "🙂A");
  const middle = item(3, "漢字");
  const last = item(3, "Z");
  const root = item(1, "", first, item(1, "", item(3, ""), middle), last);
  const select = mockSelection(root);
  const extent = () => JSON.parse(select([first, 2], [last, 1])) as unknown;
  expect(extent()).toEqual([
    { path: [0], text: "🙂A", offset: 2 },
    { path: [1, 1], text: "漢字", offset: 0 },
    { path: [2], text: "Z", offset: 1 },
  ]);
  middle.data = "別文";
  expect(extent()).toMatchObject([
    { text: "🙂A" },
    { text: "別文" },
    { text: "Z" },
  ]);
  expect(JSON.parse(select([first, 0], [first, 2]))).toHaveLength(2);
});

it("rejects an end node removed before the text walker can reach it", () => {
  const first = item(3, "before");
  const last = item(3, "after");
  const root = item(1, "", first, last);
  const select = mockSelection(root);
  const document = (root as unknown as Element).ownerDocument;
  const walk = document.createTreeWalker.bind(document);
  document.createTreeWalker = (...args) => {
    root.childNodes.pop();
    return walk(...args);
  };
  expect(() => select([first, 1], [last, 1])).toThrow("Detached selection");
});

it("records live ancestor visibility and roles on each capture", () => {
  const text = item(3, "abc");
  const root = item(1, "", text);
  const footnote = "doc-footnote";
  let hidden = true;
  const parent = {
    localName: "aside",
    parentElement: null,
    hasAttribute: (name: string) => hidden && name === "hidden",
    getAttribute: (name: string) => (name === "role" ? footnote : null),
  };
  Object.assign(text, { parentElement: parent });
  const select = mockSelection(root);
  const read = () => JSON.parse(select([text, 0], [text, 1])) as unknown;
  expect(read()).toMatchObject([
    { ancestors: [["aside", true, footnote]] },
    { ancestors: [["aside", true, footnote]] },
  ]);
  hidden = false;
  expect(read()).toMatchObject([
    { ancestors: [["aside", false, footnote]] },
    { ancestors: [["aside", false, footnote]] },
  ]);
});
