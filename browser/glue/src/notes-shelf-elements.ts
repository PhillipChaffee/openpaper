import {
  validHighlightText,
  type HighlightRef,
} from "./article-highlight-store";
import type { NotePage, NoteRow } from "./notes-library-client";
import { label } from "./reading-controls";

export const pageSize = 24;
const titleLimit = 1024;
const fieldLimit = 16384;
const actionQuoteLimit = 80;
const ariaLabel = "aria-label";
const maxUnitsPerScalar = 2;
const encoder = new TextEncoder();

export type PassageKey = { ref: HighlightRef; id: string };
type Hit = PassageKey & { button: HTMLButtonElement };

export type NotesControls = ReturnType<typeof notesControls>;

/** Fence a retired account even if its ownership predicate cannot be evaluated.
 * @param element - DOM scope retained by the selected library.
 * @param current - Synchronous proof that the selected binding is still active.
 * @returns Whether a new action or result can use this scope.
 */
export function scopeCurrent(element: HTMLElement, current: () => boolean) {
  try {
    return element.isConnected && current();
  } catch {
    return false;
  }
}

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
  status.tabIndex = -1;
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

/** Describe the confirmed matches without implying a known total.
 * @param page - Bounded page and completeness marker.
 * @param offset - Number of earlier matches.
 * @param query - Submitted query, which can select all saved passages.
 * @returns A concise live status for the current page.
 */
export function pageNotice(page: NotePage, offset: number, query: string) {
  const count = page.rows.length;
  let notice = query.trim()
    ? "No matching notes."
    : "No saved highlights or notes.";
  if (page.partial) notice = "No available passages.";
  if (count) {
    const range =
      count === 1
        ? String(offset + 1)
        : String(offset + 1) + "–" + String(offset + count);
    notice = (count === 1 ? "Passage " : "Passages ") + range + ".";
  }
  return page.partial
    ? notice + " Some articles could not be checked."
    : notice;
}

/** Move focus and scroll to a passage or another suitable connected action.
 * @param button - Jump action, pagination control or search input.
 */
export function focusPassage(button: HTMLElement) {
  button.focus({ preventScroll: true });
  button.scrollIntoView({ block: "nearest" });
}

/** Capture focus before paging can disable or hide the active control.
 * @param controls - Persistent controls for the active Notes shelf.
 * @returns The focused paging or retry control, if any.
 */
export function focusedPagingControl(controls: NotesControls) {
  const { previous, next, retry } = controls;
  return [previous, next, retry].find(
    (button) => button === document.activeElement,
  );
}

/** Preserve newer focus when possible, even if the result disables its control.
 * @param controls - Controls after the new page was painted.
 * @param control - Previously focused paging or retry action.
 */
export function preserveControlFocus(
  controls: NotesControls,
  control: HTMLButtonElement | undefined,
) {
  if (!control || (!control.disabled && !control.hidden)) return;
  const { previous, next, retry, input } = controls;
  const alternative =
    control === retry
      ? undefined
      : [previous, next].find((button) => !button.disabled);
  focusPassage(alternative ?? input);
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

/** Apply the resource metadata limit in Unicode scalars.
 * @param value - Literal title emitted by the local worker.
 * @returns Whether the title is valid and fits the capture contract.
 */
function validTitle(value: unknown) {
  return (
    validHighlightText(value) &&
    value.length <= titleLimit * maxUnitsPerScalar &&
    Array.from(value).length <= titleLimit
  );
}

/** Apply the verified highlights storage limit in UTF-8 bytes.
 * @param value - Saved quote or note emitted by the local worker.
 * @returns Whether the annotation is valid and fits the storage contract.
 */
function validAnnotation(value: unknown) {
  return (
    validHighlightText(value) &&
    value.length <= fieldLimit &&
    encoder.encode(value).byteLength <= fieldLimit
  );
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
    validTitle(title) &&
    typeof highlight.id === "string" &&
    validAnnotation(highlight.quote) &&
    validAnnotation(highlight.note)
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
    "Open passage: " +
      Array.from(row.highlight.quote).slice(0, actionQuoteLimit).join(""),
  );
  const hit = { ref: row.ref, id: row.highlight.id, button };
  button.onclick = () => {
    if (button.isConnected) return open(hit);
    return undefined;
  };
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
export function matchingHit(hits: Hit[], prior: PassageKey) {
  return hits.find(({ ref, id }) => sameRef(ref, prior.ref) && id === prior.id)
    ?.button;
}
