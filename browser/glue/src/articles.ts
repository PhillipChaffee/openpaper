import {
  displayTitle,
  listResourceSummaries,
  readResources,
} from "./resources";
import { articleLibraryRows } from "./article-library";
import { searchInWorker } from "./article-search-client";
import type { Binding } from "./confirmed";
import { bindReadingPosition, positionKey } from "./reading-position";
import { bindArticleEpub, bindArticleExport } from "./article-export";
import { bindArticlePrint } from "./article-print";

type Summary = Awaited<ReturnType<typeof listResourceSummaries>>[number];
type Article = {
  summary: Summary;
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

/**
 * Create a reading control using only literal text from the saved item.
 * @param tag - HTML element to create.
 * @param text - Visible content, never interpreted as markup.
 * @param direction - Text direction when it differs from the reader controls.
 * @returns A detached element.
 */
function label<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text: string,
  direction?: "auto" | "ltr",
) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (direction) node.setAttribute("dir", direction);
  return node;
}

/**
 * Keep an article action unavailable until the confirmed body is shown.
 * @param name - Accessible action name.
 * @param className - Reader action styling.
 * @returns An initially hidden article button.
 */
function articleControl(name: string, className: string) {
  const button = label("button", name);
  button.type = "button";
  button.className = className;
  button.hidden = true;
  return button;
}

/**
 * Create the named keyboard scroll region before its body is available.
 * @returns A hidden viewport ready to receive literal text.
 */
function articleBody() {
  const body = label("div", "");
  body.className = "article-text";
  body.hidden = true;
  body.tabIndex = 0;
  body.setAttribute("role", "region");
  body.setAttribute("aria-label", "Article text");
  return body;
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
  const status = label("div", "Opening article…");
  status.setAttribute("role", "status");
  const size = articleControl("Large type", "article-size");
  const save = articleControl("Save article JSON", "article-save");
  const print = articleControl("Print article", "article-print");
  const epub = articleControl("Save EPUB", "article-save");
  const indicator = label("p", "");
  indicator.className = "article-progress";
  indicator.hidden = true;
  const estimate = label("p", "");
  estimate.className = "article-estimate";
  estimate.hidden = true;
  const body = articleBody();
  let close = () => {};
  back.onclick = () => {
    close();
    panel.replaceChildren(list);
    article.restoreFocus();
  };
  panel.replaceChildren(back, heading);
  if (article.summary.url)
    panel.append(label("small", article.summary.url, "ltr"));
  panel.append(status, size, save, print, epub, indicator, estimate, body);
  heading.focus();
  const result = await article.read().catch(() => undefined);
  if (!status.isConnected) return;
  if (!result) {
    status.textContent = unavailable;
    return;
  }
  status.textContent = "";
  body.textContent = result.text;
  body.hidden = false;
  size.hidden = false;
  indicator.hidden = false;
  estimate.hidden = false;
  bindArticleExport(save, status, result.portable);
  bindArticlePrint(print, status);
  bindArticleEpub(epub, status, result.portable);
  close = bindReadingPosition(body, result.key, {
    button: size,
    indicator,
    estimate,
    words: result.wordEnds,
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
 * @param article.index - Zero-based feed order.
 * @param article.read - Deferred read for this exact item ID.
 * @param article.fallback - Search field to focus if this row gets hidden.
 * @returns Row for one confirmed item.
 */
function articleRow(
  panel: HTMLElement,
  list: HTMLElement,
  article: Omit<Article, "restoreFocus"> & {
    index: number;
    fallback: HTMLInputElement;
  },
) {
  const { summary, index, read, fallback } = article;
  const row = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.append(
    label("span", String(index + 1).padStart(ordinalDigits, "0")),
    label("strong", displayTitle(summary.title), "auto"),
  );
  if (summary.url) button.append(label("small", summary.url, "ltr"));
  button.onclick = () => {
    if (row.hidden || !row.isConnected) return;
    return openArticle(panel, list, {
      summary,
      read,
      restoreFocus: () => {
        (row.hidden ? fallback : button).focus();
      },
    });
  };
  row.append(button);
  return row;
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

/**
 * Hide nonmatching rows while preserving a meaningful visible keyboard target.
 * @param displayed - Result rows keyed by confirmed identity.
 * @param input - Search control belonging to the same list.
 * @param matches - Matching IDs; omitted to restore all rows.
 */
function filterRows(
  displayed: Map<string, HTMLElement>,
  input: HTMLInputElement,
  matches?: Set<string>,
) {
  for (const [id, row] of displayed) {
    const hide = !!matches && !matches.has(id);
    if (
      hide &&
      !row.hidden &&
      row.isConnected &&
      input.isConnected &&
      row.contains(document.activeElement)
    )
      input.focus();
    row.hidden = hide;
  }
}

/**
 * Own the submitted search and its results for the life of a selected panel.
 * @param view - Scoped reader and its row reconciliation callback.
 * @param view.panel - Panel disconnected when the selection changes.
 * @param view.displayed - Rows keyed by confirmed item identity.
 * @param view.controls - Search controls owned by this view.
 * @param view.reconcile - Append confirmed rows from the exact search snapshot.
 * @param find - Read matching IDs and summaries from one selected checkpoint.
 * @returns Search state and a callback to refresh the submitted query.
 */
function articleSearch(
  view: {
    panel: HTMLElement;
    displayed: Map<string, HTMLElement>;
    controls: ReturnType<typeof searchControls>;
    reconcile: (summaries: Summary[], hideNew: boolean) => void;
  },
  find: (
    query: string,
    signal: AbortSignal,
  ) => ReturnType<typeof searchInWorker>,
) {
  const { panel, displayed, reconcile, controls } = view;
  const { form, input, clear, notice } = controls;
  let query = "";
  let searchGeneration = 0;
  let pending: AbortController | undefined;
  const filter = (matches?: Set<string>) => {
    filterRows(displayed, input, matches);
  };
  const search = async () => {
    const generation = ++searchGeneration;
    pending?.abort();
    const current = () => panel.isConnected && generation === searchGeneration;
    if (!query) {
      filter();
      notice.textContent = "";
      return;
    }
    notice.textContent = "Searching offline articles…";
    pending = new AbortController();
    try {
      const result = await find(query, pending.signal);
      if (!current()) return;
      if (result) reconcile(result.summaries, true);
      const matches = result?.matches;
      filter(new Set(matches));
      notice.textContent = searchNotice(matches);
    } catch {
      if (current()) {
        filter(new Set());
        notice.textContent = "Offline search is unavailable.";
      }
    }
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const next = input.value.trim();
    if (next !== query && next) filter(new Set());
    query = next;
    return search();
  };
  clear.onclick = () => {
    input.value = query = "";
    input.focus();
    return search();
  };
  return { search, active: () => !!query };
}

/**
 * Describe the outcome of a completed local search.
 * @param matches - Matching confirmed IDs, omitted for invalid query syntax.
 * @returns Text for the reader's live status region.
 */
function searchNotice(matches?: string[]) {
  if (matches === undefined)
    return "Invalid search. Enter words or double-quoted phrases.";
  if (!matches.length) return "No matching offline articles.";
  return `${String(matches.length)} matching ${matches.length === 1 ? "article" : "articles"}.`;
}

/**
 * Render the selected replica in its own subtree so discarded reads cannot
 * change the next account or restore a signed-out view.
 * @param host - Library region cleared on account changes.
 * @param db - Local reader database.
 * @param binding - Independently selected saved account and library.
 * @returns A callback that appends newly verified immutable article identities in place.
 */
export async function showArticles(
  host: HTMLElement,
  db: IDBDatabase,
  binding: Binding,
) {
  const panel = document.createElement("div");
  const list = document.createElement("div");
  const heading = label("h2", "Offline articles");
  const controls = searchControls();
  const { displayed, status, elements, append, update } = articleLibraryRows();
  const reconcile = (summaries: Summary[], hideNew: boolean) => {
    const previous = displayed.size;
    for (const [index, summary] of summaries.entries()) {
      if (displayed.has(summary.id)) continue;
      const row = articleRow(panel, list, {
        summary,
        index,
        fallback: controls.input,
        read: async () => {
          const result = await readResources(db, binding, summary.id);
          if (result.text === undefined) return undefined;
          const { text, portable, wordEnds } = result;
          const key = await positionKey(binding, summary.id, text);
          return {
            text,
            key,
            portable,
            wordEnds: wordEnds ?? new Uint32Array(),
          };
        },
      });
      row.hidden = hideNew;
      append(summary, row);
    }
    update(previous);
  };
  const filter = articleSearch(
    { panel, displayed, controls, reconcile },
    (query, signal) =>
      searchInWorker({ database: db.name, binding, query }, panel, signal),
  );
  list.append(heading, controls.form, controls.notice, ...elements);
  panel.append(list);
  host.replaceChildren(panel);
  const refresh = async () => {
    if (filter.active()) return filter.search();
    try {
      const summaries = await listResourceSummaries(db, binding);
      if (panel.isConnected) reconcile(summaries, filter.active());
    } catch {
      if (panel.isConnected)
        status.textContent = "Offline articles are unavailable.";
    }
  };
  await refresh();
  return refresh;
}
