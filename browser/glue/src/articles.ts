import {
  displayTitle,
  listResourceSnapshot,
  type ArticleSnapshot,
  readResources,
} from "./resources";
import { articleLibraryRows, type LibraryRow } from "./article-library";
import { articleSearch } from "./article-library-search";
import { searchInWorker } from "./article-search-client";
import type { Binding } from "./confirmed";
import { positionKey } from "./reading-position";
import { label } from "./reading-controls";
import {
  openArticle,
  lifecycleMarker,
  paintLifecycle,
  type Article,
} from "./article-reader";
import { observePreferences } from "./folio-storage-events";
import { folioControls } from "./folio-controls";
import { folioPreferences } from "./folio-preferences";
import { folioRow } from "./folio-row";
import { folioSearch } from "./folio-search";
import { articleArchive } from "./article-archive";
import { folderPanel } from "./folder-panel";
import type { LibraryView } from "./article-transport";

const ordinalDigits = 2;
type FolioView = {
  binding: Binding;
  active: () => boolean;
  render: () => void;
  fallback: HTMLElement;
};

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
 * @param article.index - Zero-based feed order.
 * @param article.read - Deferred read for this exact item ID.
 * @param article.fallback - Search field to focus if this row gets hidden.
 * @returns Stable row and current metadata for one confirmed item.
 */
function articleRow(
  panel: HTMLElement,
  list: HTMLElement,
  article: Omit<Article, "restoreFocus"> & {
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
    active: folio?.active,
    preferences: folio && folioPreferences(folio.binding, summary),
    summary,
    read,
    restoreFocus: () => {
      folio?.render();
      if (current.preferences) paint?.(current.preferences);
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
    if (folio) {
      returnX = window.scrollX;
      returnY = window.scrollY;
    }
    return openArticle(panel, list, current);
  };
  row.append(button);
  return mutableRow(current, elements, folio);
}

/** Reconcile an article row with checkpoint and storage updates.
 * @param current - Selected article and any open reader controls.
 * @param elements - Stable row and metadata painters.
 * @param folio - Replica owning local preferences.
 * @returns Row callbacks retained across downloads.
 */
function mutableRow(
  current: Article,
  elements: ReturnType<typeof rowElements>,
  folio?: FolioView,
): LibraryRow {
  const { row, paint, marker } = elements;
  return {
    row,
    get preferences() {
      return current.preferences;
    },
    get summary() {
      return current.summary;
    },
    storageChanged(key) {
      if (!current.preferences?.reload(key)) return false;
      paint?.(current.preferences);
      current.openFavorite?.setAttribute(
        "aria-pressed",
        String(current.preferences.favorite),
      );
      return true;
    },
    update: (next) => {
      const replaced = current.summary.generation !== next.generation;
      const moved = current.summary.lifecycle !== next.lifecycle;
      if (folio && replaced) {
        current.leave?.();
        current.preferences = folioPreferences(folio.binding, next);
      }
      current.summary = next;
      paintLifecycle(marker, next.lifecycle);
      if ((replaced || moved) && current.preferences)
        paint?.(current.preferences);
      if (current.openLifecycle)
        paintLifecycle(current.openLifecycle, next.lifecycle);
    },
  };
}

/**
 * Build the keyboard-accessible search controls once per selected reader.
 * @returns Search form, input, clear button and live status region.
 */
function searchControls() {
  const form = document.createElement("form");
  form.className = "article-search";
  const input = document.createElement("input");
  input.type = "search";
  const caption = label("label", "Search offline articles");
  caption.append(input);
  const submit = label("button", "Search");
  submit.type = "submit";
  const clear = label("button", "Clear search");
  clear.type = "button";
  const notice = label("p", "");
  notice.setAttribute("role", "status");
  form.append(caption, submit, clear);
  return { form, input, clear, notice };
}

/** Read the selected immutable body using the same verified replica scope.
 * @param db - Local reader database.
 * @param binding - Selected replica.
 * @param id - Confirmed article identity.
 * @returns Confirmed body and its reading state, if available offline.
 */
async function loadArticle(db: IDBDatabase, binding: Binding, id: string) {
  const result = await readResources(db, binding, id);
  if (result.text === undefined) return undefined;
  const { text, portable, wordEnds } = result;
  const key = await positionKey(binding, id, text);
  return { text, key, portable, wordEnds: wordEnds ?? new Uint32Array() };
}

/** Retain an open row while applying a complete verified library snapshot.
 * @param surface - Selected panel and search field.
 * @param surface.panel - Root retained while an article is open.
 * @param surface.list - Library list retained during reading.
 * @param surface.controls - Persistent search form.
 * @param surface.library - Reconciled row identities and sort controls.
 * @param source - Replica's offline body source and actions.
 * @param source.db - Authoritative reader database.
 * @param source.binding - Selected local replica.
 * @param source.folio - Optional local display preferences and shelf context.
 * @param source.archive - Optional verified editing session.
 * @returns Reconciler for successive downloads and searches.
 */
function reconcileRows(
  surface: {
    panel: HTMLElement;
    list: HTMLElement;
    controls: ReturnType<typeof searchControls>;
    library: ReturnType<typeof articleLibraryRows>;
  },
  source: {
    db: IDBDatabase;
    binding: Binding;
    archive: Article["archive"];
    folio?: FolioView | undefined;
  },
) {
  const { panel, list, controls, library } = surface;
  const { displayed, append, update } = library;
  const { db, binding, archive } = source;
  return (snapshot: ArticleSnapshot, hideNew: boolean) => {
    const previous = displayed.size;
    for (const [index, summary] of snapshot.summaries.entries()) {
      const existing = displayed.get(summary.id);
      if (existing) {
        existing.update(summary);
        continue;
      }
      const entry = articleRow(panel, list, {
        archive,
        summary,
        index,
        fallback: controls.input,
        folio: source.folio,
        read: () => loadArticle(db, binding, summary.id),
      });
      entry.row.hidden = hideNew;
      append(entry);
    }
    update(previous);
    void archive?.refresh();
  };
}

type Selection = { binding: Binding; archive?: LibraryView | undefined };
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
      ? folioControls(panel)
      : undefined;
  const library = articleLibraryRows(controls.input, folio);
  const { displayed, elements } = library;
  const archive =
    selection.archive &&
    articleArchive(db, selection.archive, {
      title: (id) => displayTitle(displayed.get(id)?.summary.title ?? null),
      folders: library.folders,
    });
  if (folio) {
    list.className = "folio-list";
    list.append(
      folio.nav,
      folio.trash,
      folioSearch(panel, controls),
      folio.group,
    );
  } else list.append(label("h2", "Offline articles"));
  if (archive) list.append(archive.notice);
  list.append(controls.form, controls.notice, ...elements);
  panel.append(list);
  host.replaceChildren(panel);
  return { panel, list, controls, library, archive, folio };
}

/**
 * Render the selected replica in its own subtree so discarded reads cannot
 * change the next account or restore a signed-out view.
 * @param host - Library region cleared on account changes.
 * @param db - Local reader database.
 * @param selection - Independently selected saved account and library.
 * @param selection.binding - Replica scope for confirmed resources.
 * @param selection.archive - Mutations require a verified live login.
 * @returns A callback that reconciles newly verified article identities and lifecycle changes in place.
 */
export async function showArticles(
  host: HTMLElement,
  db: IDBDatabase,
  selection: { binding: Binding; archive?: LibraryView | undefined },
) {
  const { binding } = selection;
  const surface = librarySurface(host, db, selection);
  const { panel, controls, library, archive, folio } = surface;
  const rows = reconcileRows(surface, {
    db,
    binding,
    archive,
    folio: folio && {
      binding,
      render: () => {
        render();
      },
      active: () => !selection.archive || selection.archive.active(),
      fallback: folio.group,
    },
  });
  const { search, render } = articleSearch(
    {
      panel,
      library,
      controls,
      reconcile: (snapshot, hideNew) => {
        rows(snapshot, hideNew);
        folders.update(snapshot.folders);
      },
      readList: () => listResourceSnapshot(db, binding),
    },
    (query, signal) =>
      searchInWorker({ database: db.name, binding, query }, panel, signal),
  );
  const folders = folderPanel(db, selection, {
    panel,
    library,
    repaint: () => {
      render();
      void archive?.refresh();
    },
  });
  if (folio) observePreferences(panel, library.displayed, render);
  folio?.bind(render, library);
  const refresh = async () => {
    await search();
    void folders.refresh();
  };
  await refresh();
  return refresh;
}
