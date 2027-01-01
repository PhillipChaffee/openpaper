import type { ManualTagLookup } from "./article-library-panels";
import { articleLibraryRows } from "./article-library";
import { passageLibrary } from "./article-passage";
import { searchControls } from "./article-library-search";
import type { Binding } from "./confirmed";
import type { PositionReader } from "./reading-position-prompt";
import { label } from "./reading-controls";
import { folioArticleTags } from "./folio-article-tags";
import { folioNotes } from "./folio-notes";
import { folioControls } from "./folio-controls";
import { folioSelection } from "./folio-selection";
import type { FavoriteControls } from "./favorite-controls";
import { folioSearch } from "./folio-search";
import { articleArchive } from "./article-archive";
import type { LibraryView } from "./article-transport";
import type { AnnotationReader } from "./article-annotation-reader";
import { displayTitle } from "./resources";
export type Selection = {
  binding: Binding;
  archive?: LibraryView | undefined;
  favorites?: FavoriteControls | undefined;
  annotations?: Pick<AnnotationReader, "identity" | "verified"> | undefined;
  positions?: PositionReader | undefined;
  current?: (() => boolean) | undefined;
  queueChanged?: () => Promise<void>;
  bindDownload?:
    ((capture: (signal: AbortSignal) => ManualTagLookup) => void) | undefined;
  bindQueue?: (refresh: () => Promise<void>) => void;
};
/** Install the selected library controls before reading its checkpoint.
 * @param host - Root cleared on account changes.
 * @param db - Authoritative local reader database.
 * @param options - Library and private label sources.
 * @param options.selection - Confirmed replica and optional editing session.
 * @param options.reloadTags - Re-read verified names after an assignment.
 * @returns Mounted surface and its persistent controls.
 */
export function librarySurface(
  host: HTMLElement,
  db: IDBDatabase,
  options: { selection: Selection; reloadTags: () => Promise<void> },
) {
  const { selection, reloadTags } = options;
  const base = mountList(host, db, selection);
  const { panel, list, library, archive, title, notes, active } = base;
  if (archive && base.folio)
    selection.bindQueue?.(() => archive.refresh("", "settings"));
  const tags =
    library.tags &&
    folioArticleTags(selection, {
      panel,
      rows: library.rows,
      archive,
      tags: library.tags,
      title,
      listCurrent: () => list.isConnected && !!notes?.element.hidden,
      reload: reloadTags,
    });
  const surface = { ...base, tags };
  const choices = folioSelection(
    surface,
    () => active() && (selection.current?.() ?? true),
    selection,
  );
  const unfiltered = () =>
    !!base.folio?.unfiltered() &&
    library.folder.value === "all" &&
    library.tags?.select.value === "all";
  return { ...surface, choices, unfiltered };
}

/** Retain the selected library and its view controls while opening articles.
 * @param host - Root cleared when changing accounts.
 * @param db - Selected replica store.
 * @param selection - Optional live services for this account.
 * @returns Account-scoped list, row and reader controls.
 */
function mountList(host: HTMLElement, db: IDBDatabase, selection: Selection) {
  const panel = document.createElement("div");
  const list = document.createElement("div");

  const controls = searchControls();
  const folio =
    host.id === "offline-articles" && document.getElementById("appearance")
      ? folioControls(panel, host.previousElementSibling)
      : undefined;
  const library = articleLibraryRows(controls.input, folio);
  const { displayed, elements } = library;
  const title = (id: string) =>
    displayTitle(displayed.get(id)?.summary.title ?? null);
  const archive =
    selection.archive &&
    articleArchive(db, selection.archive, {
      title,
      folio: !!folio,
      queueChanged: selection.queueChanged,
      folders: library.folders,
    });
  const active = () =>
    (!selection.archive || selection.archive.active()) &&
    (!selection.favorites || selection.favorites.current());
  const notes =
    folio &&
    folioNotes(panel, displayed, {
      database: db.name,
      binding: selection.binding,
      active: () => active() && (selection.current?.() ?? true),
    });
  if (folio && notes) {
    folio.toolbar.append(library.orderAnchor);
    list.className = "folio-list";
    list.append(
      folio.nav,
      folio.trash,
      folioSearch(panel, controls, notes.element),
    );
  } else list.append(label("h2", "Offline articles"));
  if (archive) list.append(archive.notice);
  list.append(controls.form, controls.notice);
  if (folio) list.append(folio.toolbar);
  list.append(...elements);
  if (notes) list.append(notes.element);
  panel.append(list);
  host.replaceChildren(panel);
  const passages =
    folio &&
    passageLibrary(
      { panel, list, displayed },
      { db, binding: selection.binding },
    );
  const controlsView = { panel, list, controls, library };
  const tools = { archive, folio, notes, active, title };
  return { ...controlsView, ...tools, passages };
}
