import { isCaptureFolderTitle } from "./connected-capture-filing";

export type TagFiling = `tags:${string}`;
type Choice = { id: string; title: string };
const tagId =
  /^tag:(?!00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const maxTags = 64;
const prefix = "tags:";
const maxKeyLength = 4_096;
const choiceFields = 2;
const invalid = "Invalid tagged capture selection.";

/** Copy the bounded dense list before inspecting or retaining any entries.
 * @param value - Untrusted popup choices, labels or wire identifiers.
 * @returns A plain array containing only the indexed elements.
 */
function entries(value: unknown): unknown[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > maxTags ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    throw Error(invalid);
  const result: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw Error(invalid);
    result.push(value[i]);
  }
  return result;
}

/** Check the wire array before creating the local comparison key.
 * @param value - Identifiers in strictly increasing ASCII lexical order.
 * @returns Canonical local filing, including all tag prefixes.
 */
export function tagFiling(value: unknown): TagFiling {
  const ids = entries(value);
  let previous = "";
  for (const id of ids) {
    if (typeof id !== "string" || !tagId.test(id) || id <= previous)
      throw Error(invalid);
    previous = id;
  }
  return `tags:${ids.join(",")}`;
}

/** Revalidate the local key before extracting identifiers for transfer.
 * @param filing - Local pending, saved or selected filing.
 * @returns The original wire identifiers, without display labels.
 */
export function captureTagIds(filing: TagFiling) {
  const ids = filing.slice(prefix.length).split(",");
  if (tagFiling(ids) !== filing) throw Error(invalid);
  return ids;
}

/** Recognize only canonical, bounded tagged filing strings.
 * @param value - Optional selection or persisted marker.
 * @returns Whether this filing names a strict list of tags.
 */
export function isCaptureTagFiling(value: unknown): value is TagFiling {
  if (
    typeof value !== "string" ||
    value.length > maxKeyLength ||
    !value.startsWith(prefix)
  )
    return false;
  try {
    captureTagIds(value as TagFiling);
    return true;
  } catch {
    return false;
  }
}

/** Copy and check the local labels associated with a canonical filing.
 * @param filing - ID list selected for this draft.
 * @param value - One literal display label per ID in the same order.
 * @returns Independent display data retained only while pending.
 */
export function captureTagTitles(filing: TagFiling, value: unknown) {
  const titles = entries(value);
  if (
    titles.length !== captureTagIds(filing).length ||
    !titles.every(isCaptureFolderTitle)
  )
    throw Error(invalid);
  return titles;
}

/** Sort popup choices by canonical tag ID while preserving their literal titles.
 * @param choices - One to 64 distinct, named choices from the linked reader.
 * @returns A local filing key and matching titles for staging one draft.
 * @throws For malformed, duplicate or out-of-bounds choices.
 */
export function captureTagSelection(choices: readonly Choice[]) {
  const selected = entries(choices).map((value) => {
    if (
      !value ||
      typeof value !== "object" ||
      Reflect.ownKeys(value).length !== choiceFields ||
      !Object.hasOwn(value, "id") ||
      !Object.hasOwn(value, "title")
    )
      throw Error(invalid);
    const { id, title } = value as Choice;
    if (typeof id !== "string" || !isCaptureFolderTitle(title))
      throw Error(invalid);
    return { id, title };
  });
  selected.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    filing: tagFiling(selected.map(({ id }) => id)),
    tagTitles: selected.map(({ title }) => title),
  };
}
