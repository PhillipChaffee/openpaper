import {
  displayTitle,
  listResourceSnapshot,
  type ArticleSnapshot,
  type ArticleSummary,
  readResources,
} from "./resources";
import {
  articleLibraryRows,
  articleSearch,
  type LibraryRow,
} from "./article-library";
import { searchInWorker } from "./article-search-client";
import type { Binding } from "./confirmed";
import { bindReadingPosition, positionKey } from "./reading-position";
import { label, readingControls } from "./reading-controls";
import { bindArticleEpub, bindArticleExport } from "./article-export";
import { bindArticlePrint } from "./article-print";
import { articleArchive } from "./article-archive";
import { folderPanel } from "./folder-panel";
import type { LibraryView } from "./article-transport";

type Summary = ArticleSummary;
type Article = {
  summary: Summary;
  openLifecycle?: HTMLElement;
  archive: ReturnType<typeof articleArchive> | undefined;
  restoreFocus: () => void;
  read: () => Promise<
    | {
        text: string;
        key: string | undefined;
        portable: string | undefined;
        wordEnds: Uint32Array;
      }
    | undefined
  >;
};

const ordinalDigits = 2;
const unavailable = "This article is unavailable offline.";

/** Reflect lifecycle changes in an existing row or open article marker.
 * @param marker - The visible collection indicator.
 * @param lifecycle - Current confirmed lifecycle, independent of local edits.
 */
function paintLifecycle(marker: HTMLElement, lifecycle: Summary["lifecycle"]) {
  const text = lifecycle === "Trashed" ? "In Trash" : "Archived";
  if (marker.textContent !== text) marker.textContent = text;
  marker.hidden = lifecycle === "Inbox";
}

/** Display a verified collection without changing the article title or body.
 * @param summary - Metadata for the currently selected item.
 * @returns Lifecycle label, hidden for an Inbox article.
 */
function lifecycleMarker(summary: Summary) {
  const marker = label("small", "");
  marker.className = "article-lifecycle";
  paintLifecycle(marker, summary.lifecycle);
  return marker;
}

/**
 * Read the selected body while retaining its original list and focus target.
 * @param panel - Container owned by this selection only.
 * @param list - Original library contents.
 * @param article - Verified item metadata and its scoped read.
 */
async function openArticle(
  panel: HTMLElement,
  list: HTMLElement,
  article: Article,
) {
  const back = label("button", "← Back to articles");
  back.type = "button";
  const heading = label("h2", displayTitle(article.summary.title), "auto");
  heading.tabIndex = -1;
  const lifecycle = lifecycleMarker(article.summary);
  lifecycle.setAttribute("role", "status");
  article.openLifecycle = lifecycle;
  const status = label("div", "Opening article…");
  status.setAttribute("role", "status");
  status.setAttribute("aria-label", "Article actions");
  const controls = readingControls();
  const { size, share, indicator, estimate, body, style, find } = controls;
  let close = () => {};
  back.onclick = () => {
    close();
    delete article.openLifecycle;
    article.archive?.close();
    panel.replaceChildren(list);
    article.restoreFocus();
  };
  panel.replaceChildren(back, heading);
  if (article.summary.url)
    panel.append(label("small", article.summary.url, "ltr"));
  panel.append(lifecycle, status, size, share, style.panel, find.panel);
  panel.append(indicator, estimate, body);
  heading.focus();
  const result = await article.read().catch(() => undefined);
  if (!status.isConnected) return;
  if (!result) {
    status.textContent = unavailable;
    return;
  }
  status.textContent = "";
  body.textContent = result.text;
  for (const control of [body, size, share, style.panel, indicator, estimate])
    control.hidden = false;
  bindArticleExport(controls.save, status, result.portable);
  bindArticlePrint(controls.print, status);
  bindArticleEpub(controls.epub, status, result.portable);
  void article.archive?.open(article, indicator);
  close = bindReadingPosition(body, result.key, {
    button: size,
    indicator,
    estimate,
    words: result.wordEnds,
    style,
    navigate: find.bind,
  });
  if (document.activeElement === heading)
    panel.scrollIntoView({ block: "start" });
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
    fallback: HTMLInputElement;
  },
): LibraryRow {
  const { summary, index, read, fallback } = article;
  const row = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.append(
    label("span", String(index + 1).padStart(ordinalDigits, "0")),
    label("strong", displayTitle(summary.title), "auto"),
  );
  if (summary.url) button.append(label("small", summary.url, "ltr"));
  const marker = lifecycleMarker(summary);
  button.append(marker);
  const current: Article = {
    archive: article.archive,
    summary,
    read,
    restoreFocus: () => {
      (row.hidden ? fallback : button).focus();
    },
  };
  button.onclick = () => {
    if (row.hidden || !row.isConnected) return;
    return openArticle(panel, list, current);
  };
  row.append(button);
  return {
    row,
    get summary() {
      return current.summary;
    },
    update: (next) => {
      current.summary = next;
      paintLifecycle(marker, next.lifecycle);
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
  source: { db: IDBDatabase; binding: Binding; archive: Article["archive"] },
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
        read: () => loadArticle(db, binding, summary.id),
      });
      entry.row.hidden = hideNew;
      append(entry);
    }
    update(previous);
    void archive?.refresh();
  };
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
  const panel = document.createElement("div");
  const list = document.createElement("div");
  const heading = label("h2", "Offline articles");
  const controls = searchControls();
  const library = articleLibraryRows(controls.input);
  const { displayed, elements } = library;
  const archive =
    selection.archive &&
    articleArchive(db, selection.archive, {
      title: (id) => displayTitle(displayed.get(id)?.summary.title ?? null),
      folders: library.folders,
    });
  list.append(heading);
  if (archive) list.append(archive.notice);
  list.append(controls.form, controls.notice, ...elements);
  panel.append(list);
  host.replaceChildren(panel);
  const rows = reconcileRows(
    { panel, list, controls, library },
    { db, binding, archive },
  );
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
  const refresh = async () => {
    await search();
    void folders.refresh();
  };
  await refresh();
  return refresh;
}
