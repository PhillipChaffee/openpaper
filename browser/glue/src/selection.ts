/// <reference lib="dom" />

type Boundary = { path: number[]; text: string; offset: number };

/**
 * Resolve element boundaries to their first or last descendant text.
 * @param container - Node reported by the DOM Range.
 * @param offset - Offset in the container's DOM units.
 * @param start - Whether this boundary opens the selected extent.
 * @returns The text node and its UTF-16 offset.
 */
function textPoint(
  container: Node,
  offset: number,
  start: boolean,
): [Node, number] {
  if (container.nodeType !== Node.ELEMENT_NODE) return [container, offset];
  const right = offset < container.childNodes.length && (start || offset === 0);
  const index = right ? offset : offset - 1;
  let child: Node | null = container.childNodes.item(index);
  while (child && child.nodeType !== Node.TEXT_NODE)
    child = right ? child.firstChild : child.lastChild;
  if (!child) throw new RangeError("No mapped text at element boundary");
  return [child, right ? 0 : (child as Text).length];
}

/**
 * Collect the acquisition path and decoded text for a Rust mapping check.
 * @param root - Visible subtree containing the observed selection.
 * @param point - Resolved text node with its DOM offset.
 * @returns A text boundary relative to the document element.
 */
function boundary(root: Element, point: [Node, number]): Boundary {
  const [node, offset] = point;
  if (!root.contains(node))
    throw new RangeError("Selection outside captured root");
  if (node.nodeType !== Node.TEXT_NODE) throw new RangeError("Expected text");
  const text = (node as Text).data;
  const path: number[] = [];
  for (let cursor = node; cursor !== root.ownerDocument.documentElement;) {
    const parent = cursor.parentNode;
    if (!parent) throw new RangeError("Detached selection");
    path.push(Array.prototype.indexOf.call(parent.childNodes, cursor));
    cursor = parent;
  }
  return { path: path.reverse(), text, offset };
}

/**
 * Pass a DOM range to a Rust selection mapper bound to the immutable acquisition.
 * @param root - Captured parser root corresponding to the prepared source map.
 * @param range - Live DOM range over that root.
 * @param capture - Initialized Wasm capture function bound to acquired bytes and provenance.
 * @returns Original JSON selector produced by Rust.
 */
export function captureSelection(
  root: Element,
  range: Range,
  capture: (endpoints: string) => string,
): string {
  const start = boundary(
    root,
    textPoint(range.startContainer, range.startOffset, true),
  );
  const end = boundary(
    root,
    textPoint(range.endContainer, range.endOffset, false),
  );
  return capture(JSON.stringify([start, end]));
}
