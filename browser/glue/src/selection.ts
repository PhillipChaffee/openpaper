/// <reference lib="dom" />

type Ancestor = [tag: string, hidden: boolean, role: string | null];
type Boundary = {
  path: number[];
  text: string;
  offset: number;
  ancestors?: Ancestor[];
};

/**
 * Keep an explicit text point or find the nearest selected text in document order.
 * @param root - Captured parser root.
 * @param range - Live extent within that root.
 * @param start - Whether this boundary opens the selected extent.
 * @returns The text node and its UTF-16 offset.
 */
function textPoint(
  root: Element,
  range: Range,
  start: boolean,
): [Text, number] {
  const container = start ? range.startContainer : range.endContainer;
  const offset = start ? range.startOffset : range.endOffset;
  if (container.nodeType === Node.TEXT_NODE) return [container as Text, offset];

  const opposite = start ? range.endContainer : range.startContainer;
  const oppositeOffset = start ? range.endOffset : range.startOffset;
  const ancestor = range.commonAncestorContainer;
  const walker = root.ownerDocument.createTreeWalker(
    ancestor,
    NodeFilter.SHOW_TEXT,
    (node) => {
      const length = (node as Text).length;
      const edge = start ? 0 : length;
      if (
        length === 0 ||
        (node === opposite && edge === oppositeOffset) ||
        range.comparePoint(node, edge) !== 0
      )
        return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  );
  const text = (
    start ? walker.firstChild() : walker.lastChild()
  ) as Text | null;
  if (!text) throw new RangeError("No mapped text inside selection");
  return [text, start ? 0 : text.length];
}

/**
 * Collect the acquisition path and decoded text for a Rust mapping check.
 * @param root - Visible subtree containing the observed selection.
 * @param point - Resolved text node with its DOM offset.
 * @returns A text boundary relative to the document element.
 */
function boundary(root: Element, point: [Text, number]): Boundary {
  const [node, offset] = point;
  const path: number[] = [];
  for (
    let cursor: Node = node;
    cursor !== root.ownerDocument.documentElement;
  ) {
    const parent = cursor.parentNode;
    if (!parent) throw new RangeError("Detached selection");
    path.push(Array.prototype.indexOf.call(parent.childNodes, cursor));
    cursor = parent;
  }
  const observed: Boundary = { path: path.reverse(), text: node.data, offset };
  const ancestors: Ancestor[] = [];
  for (
    let element = node.parentElement;
    element;
    element = element.parentElement
  ) {
    ancestors.push([
      element.localName,
      element.hasAttribute("hidden"),
      element.getAttribute("role"),
    ]);
  }
  if (ancestors.length) observed.ancestors = ancestors;
  return observed;
}

/**
 * Pass a DOM range to a Rust selection mapper bound to the immutable reader revision.
 * @param root - Captured parser root corresponding to the prepared source map.
 * @param range - Live DOM range over that root.
 * @param capture - Initialized Wasm capture method bound to the prepared revision.
 * @returns Original JSON selector produced by Rust.
 */
export function captureSelection(
  root: Element,
  range: Range,
  capture: (endpoints: string) => string,
): string {
  if (
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer)
  )
    throw new RangeError("Selection outside captured root");
  if (range.collapsed) throw new RangeError("Empty selection");
  if (
    range.startContainer.nodeType === Node.TEXT_NODE &&
    range.endContainer.nodeType === Node.TEXT_NODE &&
    !range.toString()
  )
    throw new RangeError("No mapped text inside selection");
  const start = textPoint(root, range, true);
  const end = textPoint(root, range, false);
  const points = [boundary(root, start)];
  if (start[0] !== end[0]) {
    const walker = root.ownerDocument.createTreeWalker(
      range.commonAncestorContainer,
      NodeFilter.SHOW_TEXT,
    );
    walker.currentNode = start[0];
    for (
      let node = walker.nextNode() as Text | null;
      node !== end[0];
      node = walker.nextNode() as Text | null
    ) {
      if (!node) throw new RangeError("Detached selection");
      if (node.length) points.push(boundary(root, [node, 0]));
    }
  }
  points.push(boundary(root, end));
  return capture(JSON.stringify(points));
}
