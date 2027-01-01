import type { HighlightRef } from "./article-highlight-store";
import type { NotePage, NoteRow } from "./notes-library-client";
import { label } from "./reading-controls";

export const pageSize = 24;
const titleLimit = 1024;
const fieldLimit = 16384;
const actionQuoteLimit = 80;
const ariaLabel = "aria-label";

type Hit = { row: NoteRow; button: HTMLButtonElement };

export type NotesControls = ReturnType<typeof notesControls>;

/** Build a compact, explicit search form without retaining private input on autofill.
 * @returns The native form and its search actions.
 */
function searchForm() {
  const form = document.createElement("form");
  form.className = "folio-notes-search";
  form.setAttribute("role", "search");
  form.setAttribute(ariaLabel, "Local notes");
  const input = document.createElement("input");
  input.type = "search";
  input.enterKeyHint = "search";
  input.autocomplete = "off";
  input.placeholder = "Search notes";
  input.setAttribute(ariaLabel, "Search local notes");
  const submit = label("button", "Search");
  submit.type = "submit";
  const clear = label("button", "Clear");
  clear.type = "button";
  form.append(input, submit, clear);
  return { form, input, clear };
}

/** Mount the controls and live region for one activation of the shelf.
 * @param element - Retained section in the Folio list.
 * @returns Controls whose contents can be cleared on leaving Notes.
 */
export function notesControls(element: HTMLElement) {
  const search = searchForm();
  const reminder = label("p", "Highlights and notes are saved on this device.");
  reminder.className = "folio-notes-reminder";
  const status = label("p", "");
  status.className = "folio-notes-status";
  status.setAttribute("role", "status");
  const retry = label("button", "Retry");
  retry.type = "button";
  retry.className = "folio-notes-retry";
  retry.hidden = true;
  const results = document.createElement("div");
  results.className = "folio-notes-results";
  const pagination = document.createElement("div");
  pagination.className = "folio-notes-pages";
  const previous = label("button", "Previous");
  const next = label("button", "Next");
  previous.type = next.type = "button";
  previous.disabled = next.disabled = true;
  pagination.hidden = true;
  pagination.append(previous, next);
  element.replaceChildren(
    search.form,
    reminder,
    status,
    retry,
    results,
    pagination,
  );
  return { ...search, status, retry, results, pagination, previous, next };
}

/** Match the immutable article scope rather than the display title.
 * @param left - Article reference from a verified note record.
 * @param right - Another exact reference from a page.
 * @returns Whether both notes belong to the same immutable body.
 */
function sameRef(left: HighlightRef, right: HighlightRef) {
  return (
    left.item === right.item &&
    left.generation === right.generation &&
    left.digest === right.digest
  );
}

/** Reject unexpected text fields before mounting them in the DOM.
 * @param value - Literal field emitted by the local worker.
 * @param limit - Maximum length inherited from verified resource metadata or highlight storage.
 * @returns Whether its length is bounded and the value is text.
 */
function bounded(value: unknown, limit: number) {
  return typeof value === "string" && value.length <= limit;
}

/** Check the bounded worker row shape before using it as a render or jump target.
 * @param row - Record from the worker reply.
 * @returns Whether all fields used by Notes are present and bounded.
 */
function validRow(row: NoteRow) {
  const { ref, title, highlight } = row;
  return (
    typeof ref.item === "string" &&
    typeof ref.digest === "string" &&
    Number.isSafeInteger(ref.generation) &&
    bounded(title, titleLimit) &&
    typeof highlight.id === "string" &&
    bounded(highlight.quote, fieldLimit) &&
    bounded(highlight.note, fieldLimit)
  );
}

/** Guard the rendering boundary against malformed or oversized replies.
 * @param page - Page transferred by the dedicated local worker.
 * @returns Whether its payload is safe to render as literal text.
 */
export function validPage(page: NotePage) {
  return (
    Array.isArray(page.rows) &&
    page.rows.length <= pageSize &&
    typeof page.more === "boolean" &&
    typeof page.partial === "boolean" &&
    page.rows.every(validRow)
  );
}

/** Give each note a literal quote, optional annotation and native jump action.
 * @param row - Verified record and article metadata.
 * @param open - Scope-checked jump callback.
 * @returns The note list item and its focusable action.
 */
function noteItem(row: NoteRow, open: (hit: Hit) => Promise<void>) {
  const item = document.createElement("li");
  const quote = label("blockquote", row.highlight.quote, "auto");
  item.append(quote);
  if (row.highlight.note) item.append(label("p", row.highlight.note, "auto"));
  const button = label("button", "Open passage");
  button.className = "folio-note-open";
  button.type = "button";
  button.setAttribute(
    ariaLabel,
    "Open passage: " + row.highlight.quote.slice(0, actionQuoteLimit),
  );
  const hit = { row, button };
  button.onclick = () => open(hit);
  item.append(button);
  return { item, hit };
}

/** Render article groups in the verified worker's feed and note order.
 * @param rows - Bounded matching page.
 * @param open - Scoped callback for the retained LibraryRow integration.
 * @returns Nodes and exact hit identities for restoring focus after a read.
 */
export function groupNotes(rows: NoteRow[], open: (hit: Hit) => Promise<void>) {
  const groups: {
    ref: HighlightRef;
    list: HTMLUListElement;
    section: HTMLElement;
  }[] = [];
  const hits: Hit[] = [];
  for (const row of rows) {
    let group = groups.find(({ ref }) => sameRef(ref, row.ref));
    if (!group) {
      const section = document.createElement("section");
      section.className = "folio-notes-article";
      const title = label("h3", row.title, "auto");
      const list = document.createElement("ul");
      section.append(title, list);
      group = { ref: row.ref, list, section };
      groups.push(group);
    }
    const { hit, item } = noteItem(row, open);
    hits.push(hit);
    group.list.append(item);
  }
  return { nodes: groups.map(({ section }) => section), hits };
}

/** Locate the same passage even if its note text or position on the page changed.
 * @param hits - Freshly rendered matching records.
 * @param prior - Previously focused record.
 * @returns Exact jump action or no match when the passage left this page.
 */
export function matchingHit(hits: Hit[], prior: Hit) {
  return hits.find(
    ({ row }) =>
      sameRef(row.ref, prior.row.ref) &&
      row.highlight.id === prior.row.highlight.id,
  )?.button;
}
