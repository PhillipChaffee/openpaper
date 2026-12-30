const halves = 2;

/**
 * Map logical Unicode scalar indexes to the UTF-16 offsets used by DOM ranges.
 * @param node - The single canonical plaintext text node.
 * @returns Scalar count and reusable character geometry lookup.
 */
export function textGeometry(node: Text) {
  const offsets = new Uint32Array(node.length + 1);
  let length = 0;
  let units = 0;
  for (const scalar of node.data) {
    units += scalar.length;
    offsets[length + 1] = units;
    length++;
  }
  const range = document.createRange();
  return {
    length,
    span: (start: number, end: number) => {
      const result = document.createRange();
      result.setStart(node, offsets[start] ?? 0);
      result.setEnd(node, offsets[end] ?? 0);
      return result;
    },
    rect(index: number) {
      range.setStart(node, offsets[index] ?? 0);
      range.setEnd(node, offsets[index + 1] ?? 0);
      return range.getBoundingClientRect();
    },
  };
}

/**
 * Find the first scalar on the visible top line with logarithmic range queries.
 * @param geometry - Cached logical character mapping for the revision.
 * @param edge - The top edge of the scrolling viewport.
 * @returns A logical scalar index, independent of repeated text and line widths.
 */
export function firstVisible(
  geometry: ReturnType<typeof textGeometry>,
  edge: number,
) {
  let low = 0;
  let high = geometry.length - 1;
  while (low < high) {
    const middle = Math.floor((high + low) / halves);
    if (geometry.rect(middle).bottom <= edge) low = middle + 1;
    else high = middle;
  }
  return low;
}
