import type { articleLibraryRows, LibraryRow } from "./article-library";
type Library = ReturnType<typeof articleLibraryRows>;
export type Story = { entry: LibraryRow; button: HTMLButtonElement };
export type Draft = {
  shown: Story[];
  snapshot: string;
  projection: string | undefined;
  expected: readonly string[] | undefined;
  selected: Set<Story>;
  origin: HTMLButtonElement;
  anchor?: Story | undefined;
};
/** Read in DOM order, with the same hidden predicate used by search and the local filters.
 * @param library - Current confirmed rows and their native controls.
 * @param stories - Stable story buttons indexed by their list element.
 * @returns Visible stories and the display state to compare immediately before dispatch.
 */
export function visible(library: Library, stories: Map<Element, Story>) {
  const shown: Story[] = [];
  for (const row of Array.from(library.rows.children)) {
    const story = stories.get(row);
    if (story && !story.entry.row.hidden) shown.push(story);
  }
  const expected =
    library.order.value === "manual" ? library.tags?.order : undefined;
  const complete =
    expected?.length === library.displayed.size &&
    expected.every((id, i) => {
      const entry = library.displayed.get(id);
      return (
        entry?.summary.generation === 1 &&
        entry.row === library.rows.children[i]
      );
    });
  const snapshot = JSON.stringify([
    location.hash,
    library.folder.value,
    library.order.value,
    library.tags?.select.value,
    library.tags?.revision(complete),
    library.folders(),
    complete && expected,
    shown.map((s) => s.entry.summary),
  ]);
  return {
    shown,
    snapshot,
    projection: complete ? library.tags?.projection() : undefined,
    expected: complete ? expected : undefined,
  };
}

/** Toggle the contiguous displayed range without including filtered stories.
 * @param draft - Selection anchored to this exact ordered snapshot.
 * @param story - Clicked native story button.
 * @param range - Shift modifier at activation.
 */
export function toggle(draft: Draft, story: Story, range: boolean) {
  const { shown, selected } = draft;
  const end = shown.indexOf(story);
  if (end < 0) return;
  const start = range && draft.anchor ? shown.indexOf(draft.anchor) : end;
  const remove = selected.has(story);
  for (const item of shown.slice(
    Math.min(start, end),
    Math.max(start, end) + 1,
  )) {
    if (remove) selected.delete(item);
    else selected.add(item);
  }
  draft.anchor = story;
}
