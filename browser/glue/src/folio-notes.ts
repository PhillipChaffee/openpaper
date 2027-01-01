import type { LibraryRow } from "./article-library";
import { confirmedScope, type Binding } from "./confirmed";
import { notesShelf } from "./notes-shelf";
import { scopeCurrent } from "./notes-shelf-elements";

/** Bind local Notes to the selected reader and its retained article identities.
 * @param panel - Ownership root that stays connected while a passage is open.
 * @param displayed - Confirmed source rows including those outside the visible filters.
 * @param source - Selected replica and its live selection and grant checks.
 * @param source.database - Local database of the confirmed library.
 * @param source.binding - Replica whose scope is pinned when this reader is mounted.
 * @param source.active - Current grant and library selection.
 * @returns Hidden shelf with a single session per visit.
 */
export function folioNotes(
  panel: HTMLElement,
  displayed: Map<string, LibraryRow>,
  source: { database: string; binding: Binding; active: () => boolean },
) {
  const binding = structuredClone(source.binding);
  const scope = JSON.stringify(confirmedScope(binding));
  const current = () =>
    source.active() && scope === JSON.stringify(confirmedScope(source.binding));
  const notes = notesShelf({
    database: source.database,
    binding,
    current,
    openPassage: async (request) => {
      const entry = displayed.get(request.ref.item);
      return entry?.openPassage?.(request) ?? false;
    },
  });
  const observer = new MutationObserver(() => {
    if (scopeCurrent(panel, current)) return;
    observer.disconnect();
    notes.hide();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return notes;
}
