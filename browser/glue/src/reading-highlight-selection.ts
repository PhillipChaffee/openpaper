import type { ReadingNavigation } from "./reading-position";

const highlightName = "openpaper-notes";
const unpairedSurrogate = /[\uD800-\uDFFF]/u;

/** Resolve a boundary only on the canonical text node or its viewport.
 * @param body - Viewport containing exactly one text node.
 * @param node - Canonical text node.
 * @param point - Native range endpoint in DOM coordinates.
 * @param point.container - Node identified by the boundary.
 * @param point.offset - UTF-16 or child-slot offset within that node.
 * @returns UTF-16 offset, or an invalid coordinate.
 */
function textOffset(
  body: HTMLElement,
  node: Text,
  point: { container: Node; offset: number },
) {
  const { container, offset } = point;
  if (container === node) return offset;
  if (container === body) {
    if (offset === 0) return 0;
    if (offset === 1) return node.data.length;
  }
  return -1;
}

/** Extract a normalized range without consulting rendered selection text.
 * @param body - Connected viewport containing one canonical text node.
 * @param text - Exact immutable revision supplied to Rust.
 * @param selection - Native selection, potentially reversed or unavailable.
 * @returns Original quote with half-open Unicode scalar offsets.
 */
export function selectedPassage(
  body: HTMLElement,
  text: string,
  selection: Selection | null,
): { start: number; end: number; quote: string } | undefined {
  try {
    const node = body.firstChild;
    if (
      !body.isConnected ||
      body.childNodes.length !== 1 ||
      !(node instanceof Text) ||
      node.data !== text ||
      unpairedSurrogate.test(text) ||
      selection?.rangeCount !== 1
    )
      return undefined;
    const range = selection.getRangeAt(0);
    if (range.collapsed) return undefined;
    const start = textOffset(body, node, {
      container: range.startContainer,
      offset: range.startOffset,
    });
    const end = textOffset(body, node, {
      container: range.endContainer,
      offset: range.endOffset,
    });
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end > text.length ||
      start >= end
    )
      return undefined;
    const prefix = text.slice(0, start);
    const quote = text.slice(start, end);
    if (
      unpairedSurrogate.test(prefix) ||
      unpairedSurrogate.test(quote) ||
      /^\p{White_Space}*$/u.test(quote)
    )
      return undefined;
    const scalarStart = Array.from(prefix).length;
    return {
      start: scalarStart,
      end: scalarStart + Array.from(quote).length,
      quote,
    };
  } catch {
    return undefined;
  }
}

/** Paint notes through native CSS highlights while keeping the article intact.
 * @param navigation - Scalar-to-DOM range mapping for this article opening.
 * @param highlights - Exact independent note spans, including overlaps.
 * @returns Cleanup limited to the registration created by this call.
 */
export function paintHighlights(
  navigation: Pick<ReadingNavigation, "span">,
  highlights: readonly { start: number; end: number }[],
): () => void {
  const noop = () => {};
  try {
    if (
      !highlights.length ||
      typeof Highlight === "undefined" ||
      typeof CSS === "undefined" ||
      !("highlights" in CSS)
    )
      return noop;
    const registry = CSS.highlights;
    const mark = new Highlight(
      ...highlights.map(({ start, end }) => navigation.span(start, end)),
    );
    // Leave Find's active match above saved passages even after a refresh.
    mark.priority = -1;
    const clear = () => {
      try {
        if (registry.get(highlightName) === mark)
          registry.delete(highlightName);
      } catch {
        // A blocked CSS registry cannot interfere with reading.
      }
    };
    try {
      registry.set(highlightName, mark);
    } catch {
      clear();
    }
    return clear;
  } catch {
    return noop;
  }
}
