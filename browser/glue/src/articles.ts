import {
  displayTitle,
  listResourceSnapshot,
  type ArticleSnapshot,
} from "./resources";
import { articleLibraryRows, type LibraryRow } from "./article-library";
import { passageLibrary } from "./article-passage";
import { articleSearch, searchControls } from "./article-library-search";
import { searchInWorker } from "./article-search-client";
import type { Binding } from "./confirmed";
import { loadArticle } from "./article-opening";
import type { PositionReader } from "./reading-position-prompt";
import { label } from "./reading-controls";
import { openArticle, lifecycleMarker, type Article } from "./article-reader";
import { observePreferences } from "./folio-storage-events";
import { folioNotes } from "./folio-notes";
import { folioControls } from "./folio-controls";
import { folioSelection } from "./folio-selection";
import { folioRow } from "./folio-row";
import {
  rowPreferences,
  mutableRow,
  type FolioView,
} from "./article-row-state";
import type { FavoriteControls } from "./favorite-controls";
import { folioSearch } from "./folio-search";
import { articleArchive } from "./article-archive";
import { libraryPanels } from "./article-library-panels";
import type { LibraryView } from "./article-transport";
import { articleHighlightStore } from "./article-highlight-store";
import type { AnnotationReader } from "./article-annotation-reader";

const ordinalDigits = 2;

/** Render verified metadata in the selected reader layout.
 * @param summary - Confirmed article identity and display fields.
 * @param index - Zero-based recorded ordinal.
 * @param folio - Whether the installed reading surface is active.
 * @returns Stable row, open action and painters for mutable metadata.
 */
function rowElements(
  summary: Article["summary"],
  index: number,
  folio: boolean,
) {
  const row = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  const ordinal = label("span", String(index + 1).padStart(ordinalDigits, "0"));
  const title = label("strong", displayTitle(summary.title), "auto");
  button.append(ordinal, title);
  if (summary.url) {
    const url = label("small", summary.url, "ltr");
    if (folio) url.className = "folio-url";
    button.append(url);
  }
  const marker = lifecycleMarker(summary);
  const paint = folio
    ? folioRow(button, summary, { index, title, marker })
    : undefined;
  if (folio) {
    ordinal.className = "folio-ordinal";
    title.className = "folio-title";
    row.className = "folio-row";
    button.className = "folio-open";
  }
  button.append(marker);
  return { row, button, paint, marker };
}

/**
 * Build a row that keeps its identity and focus target through a later download.
 * @param panel - Reading region for this selected replica.
 * @param list - Original list retained while reading an article.
 * @param article - Summary, ordinal and independently scoped body reader.
 * @param article.summary - Confirmed metadata.
 * @param article.archive - Optional update controls for the selected session.
 * @param article.passages - Optional library owner of local passage requests.
 * @param article.index - Zero-based feed order.
 * @param article.read - Deferred read for this exact item ID.
 * @param article.fallback - Search field to focus if this row gets hidden.
 * @returns Stable row and current metadata for one confirmed item.
 */
function articleRow(
  panel: HTMLElement,
  list: HTMLElement,
  article: Omit<Article, "restoreFocus"> & {
    passages: ReturnType<typeof passageLibrary> | undefined;
    index: number;
    fallback: HTMLElement;
    folio?: FolioView | undefined;
  },
): LibraryRow {
  const { summary, index, read, fallback, folio } = article;
  const elements = rowElements(summary, index, !!folio);
  const { row, button, paint } = elements;
  const current: Article = {
    archive: article.archive,
    positions: article.positions,
    highlights: article.highlights,
    active: folio?.active,
    preferences: folio && rowPreferences(folio, summary),
    summary,
    read,
    restoreFocus: (returnToResults) => {
      folio?.render();
      if (current.preferences) paint?.(current.preferences);
      if (returnToResults) {
        returnToResults();
        return;
      }
      const target =
        folio && !fallback.getClientRects().length ? folio.fallback : fallback;
      if (folio && !row.hidden) {
        button.focus({ preventScroll: true });
        window.scrollTo(returnX, returnY);
      } else (row.hidden ? target : button).focus();
    },
  };
  if (current.preferences) paint?.(current.preferences);
  let returnX = 0;
  let returnY = 0;
  button.onclick = () => {
    if (row.hidden || !row.isConnected) return;
    article.passages?.invalidate();
    if (folio) {
      returnX = window.scrollX;
      returnY = window.scrollY;
    }
    return openArticle(panel, list, current);
  };
  row.append(button);
  const entry = mutableRow(current, elements, folio);
  if (article.passages)
    entry.openPassage = article.passages.open(current, entry);
  return entry;
}

/** Retain an open row while applying a complete verified library snapshot.
 * @param surface - Selected panel and search field.
 * @param surface.panel - Root retained while an article is open.
 * @param surface.list - Library list retained during reading.
 * @param surface.controls - Persistent search form.
 * @param surface.passages - Retires pending passage requests on reconciliation.
 * @param surface.library - Reconciled row identities and sort controls.
 * @param source - Replica's offline body source and actions.
 * @param source.db - Authoritative reader database.
 * @param source.binding - Selected local replica.
 * @param source.folio - Optional local display preferences and shelf context.
 * @param source.archive - Optional verified editing session.
 * @param source.positions - Optional reading position subscriber.
 * @param source.annotations - Selected session eligible for article consent.
 * @param source.current - Liveness of the selected account and replica.
 * @returns Reconciler for successive downloads and searches.
 */
function reconcileRows(
  surface: {
    panel: HTMLElement;
    list: HTMLElement;
    passages: ReturnType<typeof passageLibrary> | undefined;
    controls: ReturnType<typeof searchControls>;
    library: ReturnType<typeof articleLibraryRows>;
  },
  source: {
    db: IDBDatabase;
    binding: Binding;
    archive: Article["archive"];
    positions?: PositionReader | undefined;
    annotations?: Selection["annotations"];
    current?: (() => boolean) | undefined;
    folio?: FolioView | undefined;
  },
) {
  const { panel, list, controls, library } = surface;
  const { displayed, append, update } = library;
  const { db, binding, archive } = source;
  return (snapshot: ArticleSnapshot, hideNew: boolean) => {
    surface.passages?.invalidate();
    const previous = displayed.size;
    for (const [index, summary] of snapshot.summaries.entries()) {
      const existing = displayed.get(summary.id);
      if (existing) {
        existing.update(summary);
        continue;
      }
      const entry = articleRow(panel, list, {
        passages: surface.passages,
        archive,
        positions: source.positions,
        highlights: source.folio && {
          annotations: source.annotations && {
            db,
            binding,
            ...source.annotations,
          },
          current: () => panel.isConnected && (source.current?.() ?? true),
          open: (ref, text, guard) =>
            articleHighlightStore(db, binding, ref, text, guard),
        },
        summary,
        index,
        fallback: controls.input,
        folio: source.folio,
        read: () => loadArticle(db, binding, summary.id),
      });
      entry.row.hidden = hideNew;
      append(entry);
    }
    update(previous, snapshot.organization);
    void archive?.refresh();
  };
}

type Selection = {
  binding: Binding;
  archive?: LibraryView | undefined;
  favorites?: FavoriteControls | undefined;
  annotations?: Pick<AnnotationReader, "identity" | "verified"> | undefined;
  positions?: PositionReader | undefined;
  current?: (() => boolean) | undefined;
};
/** Install the selected library controls before reading its checkpoint.
 * @param host - Root cleared on account changes.
 * @param db - Authoritative local reader database.
 * @param selection - Confirmed replica and optional editing session.
 * @returns Mounted surface and its persistent controls.
 */
function librarySurface(
  host: HTMLElement,
  db: IDBDatabase,
  selection: Selection,
) {
  const panel = document.createElement("div");
  const list = document.createElement("div");

  const controls = searchControls();
  const folio =
    host.id === "offline-articles" && document.getElementById("appearance")
      ? folioControls(panel, host.previousElementSibling)
      : undefined;
  const library = articleLibraryRows(controls.input, folio);
  const { displayed, elements } = library;
  const archive =
    selection.archive &&
    articleArchive(db, selection.archive, {
      title: (id) => displayTitle(displayed.get(id)?.summary.title ?? null),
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
  const surface = { panel, list, controls, library, archive, folio, notes };
  const choices = folioSelection(
    surface,
    () => active() && (selection.current?.() ?? true),
    selection,
  );
  return { ...surface, choices, passages, active };
}

/**
 * Render the selected replica in its own subtree so discarded reads cannot
 * change the next account or restore a signed-out view.
 * @param host - Library region cleared on account changes.
 * @param db - Local reader database.
 * @param selection - Independently selected saved account and library.
 * @param selection.binding - Replica scope for confirmed resources.
 * @param selection.archive - Mutations require a verified live login.
 * @param selection.positions - Optional reading position connection for this replica.
 * @param selection.annotations - Optional note sync in the selected library.
 * @returns A callback that reconciles newly verified article identities and lifecycle changes in place.
 */
export async function showArticles(
  host: HTMLElement,
  db: IDBDatabase,
  selection: Selection,
) {
  const { binding } = selection;
  const surface = librarySurface(host, db, selection);
  const { panel, library, archive, folio, choices, notes } = surface;
  const rows = reconcileRows(surface, {
    db,
    binding,
    archive,
    positions: selection.positions,
    annotations: selection.annotations,
    current: selection.current,
    folio: folio && {
      binding,
      render: () => {
        render();
      },
      active: surface.active,
      fallback: folio.group,
      favorites: selection.favorites,
    },
  });
  const { search, render } = articleSearch(
    {
      ...surface,
      selection: choices,
      reconcile: (snapshot, hideNew, refreshNames) => {
        rows(snapshot, hideNew);
        panels.update(snapshot, refreshNames);
        if (folio)
          selection.favorites?.present([...library.displayed.values()], render);
        void notes?.refresh();
      },
      readList: () => listResourceSnapshot(db, binding),
    },
    (query, signal) =>
      searchInWorker({ database: db.name, binding, query }, panel, signal),
  );
  const panels = libraryPanels(db, selection, {
    ...surface,
    render,
    beforeFilterChange: choices?.leave,
  });
  if (folio) observePreferences(panel, library.displayed, render);
  folio?.bind(choices?.onChange(render) ?? render, library, notes);
  const refresh = async () => {
    surface.passages?.invalidate();
    await search(!!notes);
    void panels.refresh();
  };
  await refresh();
  return refresh;
}
