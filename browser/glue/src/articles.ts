import { listResourceSummaries, readResources } from "./resources";
import type { Binding } from "./confirmed";
import { bindReadingPosition, positionKey } from "./reading-position";

type Summary = Awaited<ReturnType<typeof listResourceSummaries>>[number];
type Article = {
  summary: Summary;
  button: HTMLButtonElement;
  read: () => Promise<{ text: string; key?: string } | undefined>;
};

const ordinalDigits = 2;
const unavailable = "This article is unavailable offline.";

/**
 * Create a reading control using only literal text from the saved item.
 * @param tag - HTML element to create.
 * @param text - Visible content, never interpreted as markup.
 * @returns A detached element.
 */
function label<K extends keyof HTMLElementTagNameMap>(tag: K, text: string) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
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
  const heading = label(
    "h2",
    article.summary.title?.trim() ? article.summary.title : "Untitled article",
  );
  heading.tabIndex = -1;
  const status = label("div", "Opening article…");
  status.setAttribute("role", "status");
  const size = label("button", "Large type");
  size.type = "button";
  size.className = "article-size";
  size.hidden = true;
  const body = label("div", "");
  body.className = "article-text";
  body.hidden = true;
  let close = () => {};
  back.onclick = () => {
    close();
    panel.replaceChildren(list);
    article.button.focus();
  };
  panel.replaceChildren(back, heading);
  if (article.summary.url) panel.append(label("small", article.summary.url));
  panel.append(status, size, body);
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
  body.tabIndex = 0;
  body.setAttribute("role", "region");
  body.setAttribute("aria-label", "Article text");
  size.hidden = false;
  close = bindReadingPosition(body, result.key, size);
}

/**
 * Build a row that keeps its identity and focus target through a later download.
 * @param panel - Reading region for this selected replica.
 * @param list - Original list retained while reading an article.
 * @param article - Summary, ordinal and independently scoped body reader.
 * @param article.summary - Confirmed metadata.
 * @param article.index - Zero-based feed order.
 * @param article.read - Deferred read for this exact item ID.
 * @returns Row for one confirmed item.
 */
function articleRow(
  panel: HTMLElement,
  list: HTMLElement,
  article: Omit<Article, "button"> & { index: number },
) {
  const { summary, index, read } = article;
  const row = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.append(
    label("span", String(index + 1).padStart(ordinalDigits, "0")),
    label("strong", summary.title?.trim() ? summary.title : "Untitled article"),
  );
  if (summary.url) button.append(label("small", summary.url));
  button.onclick = () => openArticle(panel, list, { summary, button, read });
  row.append(button);
  return row;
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
  const status = label("p", "Loading articles…");
  status.setAttribute("role", "status");
  list.append(heading, status);
  panel.append(list);
  host.replaceChildren(panel);
  const rows = document.createElement("ol");
  const displayed = new Set<string>();
  const refresh = async () => {
    try {
      const summaries = await listResourceSummaries(db, binding);
      if (!panel.isConnected) return;
      if (!summaries.length) {
        status.textContent = "No offline articles in this library.";
        return;
      }
      if (!displayed.size) list.replaceChildren(heading, rows);
      for (const [index, summary] of summaries.entries()) {
        if (displayed.has(summary.id)) continue;
        rows.append(
          articleRow(panel, list, {
            summary,
            index,
            read: async () => {
              const { text } = await readResources(db, binding, summary.id);
              if (text === undefined) return undefined;
              const key = await positionKey(binding, summary.id, text);
              return { text, ...(key ? { key } : {}) };
            },
          }),
        );
        displayed.add(summary.id);
      }
    } catch {
      if (panel.isConnected)
        status.textContent = "Offline articles are unavailable.";
    }
  };
  await refresh();
  return refresh;
}
