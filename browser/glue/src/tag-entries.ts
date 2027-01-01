/** Pair confirmed tag IDs with their verified names and creation ordinals.
 * @param ids - Confirmed tags in creation order.
 * @param names - Local display names keyed by tag ID.
 * @param offset - Number of preceding tags omitted from the page.
 * @returns Literal labels including a distinct ordinal for duplicate names.
 */
export function tagEntries(
  ids: readonly string[],
  names?: ReadonlyMap<string, string>,
  offset = 0,
) {
  return ids.map((id, index) => {
    const ordinal = "Tag " + String(offset + index + 1);
    const name = names?.get(id);
    return { id, title: name ? name + " · " + ordinal : ordinal };
  });
}
