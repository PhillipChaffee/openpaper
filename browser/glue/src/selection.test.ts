import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureSelection } from "./selection";

type Item = {
  nodeType: number;
  data: string;
  length: number;
  parentNode: Item | null;
  firstChild: Item | null;
  lastChild: Item | null;
  childNodes: Item[] & { item: (index: number) => Item | null };
  contains: (item: Item) => boolean;
};

/**
 * Build only the node relationships used by the adapter.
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
    firstChild: children[0] ?? null,
    lastChild: children.at(-1) ?? null,
    childNodes: Object.assign(children, {
      item: (index: number) => children[index] ?? null,
    }),
    contains: (candidate) =>
      candidate === node || children.some((child) => child.contains(candidate)),
  };
  for (const child of children) child.parentNode = node;
  return node;
}

beforeEach(() => {
  vi.stubGlobal("Node", { TEXT_NODE: 3, ELEMENT_NODE: 1 });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("passes ordered element and text boundaries to the supplied Rust bridge", () => {
  const a = item(3, "a🙂"),
    b = item(3, "b"),
    group = item(1, "", a, b);
  const root = item(1, "", item(8, "comment"), group);
  Object.assign(root, { ownerDocument: { documentElement: root } });
  const select = (
    [start, left]: [Item, number],
    [end, right]: [Item, number],
  ) =>
    captureSelection(
      root as unknown as Element,
      {
        startContainer: start,
        startOffset: left,
        endContainer: end,
        endOffset: right,
      } as unknown as Range,
      (points) => points,
    );
  expect(JSON.parse(select([root, 1], [root, 2]))).toEqual([
    { path: [1, 0], text: "a🙂", offset: 0 },
    { path: [1, 1], text: "b", offset: 1 },
  ]);
  expect(JSON.parse(select([a, 1], [group, 0]))).toEqual([
    { path: [1, 0], text: "a🙂", offset: 1 },
    { path: [1, 0], text: "a🙂", offset: 0 },
  ]);
  const parent = group.parentNode;
  group.parentNode = null;
  expect(() => select([a, 0], [b, 0])).toThrow("Detached");
  group.parentNode = parent;
  expect(() => select([root, 0], [b, 0])).toThrow("No mapped text");
  expect(() => select([item(3, "other"), 0], [b, 0])).toThrow("outside");
  expect(() => select([root.childNodes[0] as Item, 0], [b, 0])).toThrow(
    "Expected text",
  );
});
