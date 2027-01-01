import {
  prepare_highlight_search,
  restore_resources,
  type HighlightSearch,
  type PreparedResources,
} from "../../../target/browser-store/openpaper_browser";
import {
  searchStoredHighlights,
  validHighlightText,
  type Highlight,
  type HighlightRef,
} from "./article-highlight-store";
import type { Binding } from "./confirmed";
import { positionIdentity } from "./reading-position";
import {
  displayTitle,
  resourceCheckpoint,
  takeSummaries,
  type ArticleSummary,
} from "./resources";

export type NoteRow = {
  ref: HighlightRef;
  title: string;
  highlight: Highlight;
};
export type NotePage = { rows: NoteRow[]; more: boolean; partial: boolean };
export type NoteSelection = { binding: Binding; query: string; offset: number };

const pageSize = 24;
const unavailable = "Offline notes are unavailable";
type Scan = {
  db: IDBDatabase;
  binding: Binding;
  view: PreparedResources;
  search: HighlightSearch;
};

/** Verify one article's reference and select the matching records in its image.
 * @param scan - Fixed resource snapshot and compiled search.
 * @param article - Summary from the same verified snapshot.
 * @returns Matched records and their display metadata, or undefined for an unverifiable article.
 */
async function matchingArticle(scan: Scan, article: ArticleSummary) {
  try {
    const { db, binding, view, search } = scan;
    const text = view.text(article.id);
    if (!validHighlightText(text)) return undefined;
    const identity = await positionIdentity(binding, article.id, text);
    if (!identity) return undefined;
    const ref = {
      item: article.id,
      generation: article.generation,
      digest: identity.digest,
    };
    const highlights = await searchStoredHighlights(
      db,
      binding,
      ref,
      text,
      search,
    );
    return { ref, title: displayTitle(article.title), highlights };
  } catch {
    return undefined;
  }
}

/** Walk confirmed articles in feed order, keeping at most one page of results.
 * @param scan - Fixed resource snapshot and compiled search.
 * @param offset - Number of matching annotations to skip.
 * @returns Page and one-row lookahead indicator.
 */
async function scanNotes(scan: Scan, offset: number): Promise<NotePage> {
  const page: NotePage = { rows: [], more: false, partial: false };
  for (const article of takeSummaries(scan.view.summaries())) {
    if (article.lifecycle === "Trashed") continue;
    const match = await matchingArticle(scan, article);
    if (!match) {
      page.partial = true;
      continue;
    }
    for (const highlight of match.highlights) {
      if (offset > 0) {
        offset--;
        continue;
      }
      if (page.rows.length === pageSize) {
        page.more = true;
        return page;
      }
      page.rows.push({ ref: match.ref, title: match.title, highlight });
    }
  }
  return page;
}

/** Search local annotations against one verified resource checkpoint.
 * @param db - Independent connection owned by the search worker.
 * @param selection - Replica, literal submitted query and matching annotation offset.
 * @returns Bounded matching rows, or undefined for an invalid search query.
 */
export async function searchNotes(
  db: IDBDatabase,
  selection: NoteSelection,
): Promise<NotePage | undefined> {
  const { offset, query } = selection;
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw Error("Invalid notes offset");
  if (!validHighlightText(query)) return undefined;
  const search = prepare_highlight_search(query);
  if (!search) return undefined;
  try {
    const binding = structuredClone(selection.binding);
    const { saved, state, cursor } = await resourceCheckpoint(db, binding);
    if (cursor === null) return { rows: [], more: false, partial: false };
    const view = restore_resources(saved, cursor, state);
    try {
      return await scanNotes({ db, binding, view, search }, offset);
    } finally {
      view.free();
    }
  } catch {
    throw Error(unavailable);
  } finally {
    search.free();
  }
}
