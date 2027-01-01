const all = "all";
const root = "root";
type Folder = Readonly<{ id: string; title: string }>;

/** Build an option with literal, accessible text.
 * @param value - Stable folder ID or a reserved filter value.
 * @param title - Visible name of the choice.
 * @returns A native select option.
 */
export function option(value: string, title: string) {
  const node = document.createElement("option");
  node.value = value;
  node.dir = "auto";
  node.textContent = title;
  return node;
}

/** Pair confirmed folder IDs with optional names in creation order.
 * @param ids - Current folder identities.
 * @param labels - Known names keyed by identity.
 * @param offset - Number of earlier folders omitted from this slice.
 * @returns Picker entries with stable ordinal labels.
 */
export function folderEntries(
  ids: readonly string[],
  labels?: ReadonlyMap<string, string>,
  offset = 0,
) {
  return ids.map((id, index) => {
    const fallback = `Folder ${String(offset + index + 1)}`;
    const title = labels?.get(id);
    return { id, title: title ? title + " · " + fallback : fallback };
  });
}

/** Maintain the confirmed folders of this selected library in creation order.
 * @param input - Fallback focus if the folder selector becomes hidden.
 * @param browsingFolders - Whether the active shelf awaits its first folder.
 * @returns Selector, membership test, result scope and the current folder names.
 */
export function folderFilter(
  input: HTMLInputElement,
  browsingFolders?: () => boolean,
) {
  const caption = document.createElement("label");
  caption.textContent = "Folder";
  caption.className = "article-order";
  caption.hidden = true;
  const select = document.createElement("select");
  select.id = "article-folder-filter";
  select.append(option(all, "All folders"), option(root, "No folder"));
  select.value = all;
  caption.append(select);
  let names: readonly Folder[] = [];

  const update = (
    ids: readonly string[],
    labels?: ReadonlyMap<string, string>,
  ) => {
    const next = folderEntries(ids, labels);
    if (
      next.length === names.length &&
      next.every(
        ({ id, title }, i) => names[i]?.id === id && names[i].title === title,
      )
    )
      return;
    const selected =
      !names.length && browsingFolders?.() ? (ids[0] ?? all) : select.value;
    names = next;
    select.replaceChildren(
      option(all, "All folders"),
      option(root, "No folder"),
      ...names.map(({ id, title }) => option(id, title)),
    );
    select.value =
      selected === root || names.some(({ id }) => id === selected)
        ? selected
        : all;
    if (!ids.length) {
      select.value = all;
      if (input.isConnected && caption.contains(document.activeElement))
        input.focus();
    }
    caption.hidden = !ids.length;
  };
  const includes = (folder: string | null) =>
    select.value === all ||
    (select.value === root ? folder === null : folder === select.value);
  const scope = () =>
    select.value === root
      ? "the library root"
      : names.find(({ id }) => id === select.value)?.title;
  return { caption, select, update, includes, scope, folders: () => names };
}
