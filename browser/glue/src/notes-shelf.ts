import type { HighlightRef } from "./article-highlight-store";
import type { Binding } from "./confirmed";
import { searchNotesInWorker, type NotePage } from "./notes-library-client";
import {
  groupNotes,
  matchingHit,
  notesControls,
  pageSize,
  validPage,
  type NotesControls,
} from "./notes-shelf-elements";

export type NotesPassageRequest = {
  ref: HighlightRef;
  id: string;
  current: () => boolean;
  restoreFocus: () => void;
};

type Options = {
  database: string;
  binding: Binding;
  current: () => boolean;
  openPassage: (request: NotesPassageRequest) => Promise<boolean>;
};

type Hit = ReturnType<typeof groupNotes>["hits"][number];

const searchUnavailable = "Offline notes are unavailable. Try again.";
const passageUnavailable =
  "This passage is unavailable offline. Try opening it again or search again.";
const invalid =
  "Invalid search. Enter words or double-quoted phrases (up to 32 words and 1024 UTF-8 bytes).";
const ariaDisabled = "aria-disabled";

/** Describe the confirmed matches without implying a known total.
 * @param page - Bounded page and completeness marker.
 * @param offset - Number of earlier matches.
 * @param query - Submitted query, which can select all saved passages.
 * @returns A concise live status for the current page.
 */
function pageNotice(page: NotePage, offset: number, query: string) {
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

/** Move focus and scroll to a passage after its original library is remounted.
 * @param button - Connected jump action, or the search input as a fallback.
 */
function focusPassage(button: HTMLElement) {
  button.focus({ preventScroll: true });
  button.scrollIntoView({ block: "nearest" });
}

/** Fence a retired account even if its ownership predicate cannot be evaluated.
 * @param element - DOM scope retained by the selected library.
 * @param current - Synchronous proof that the selected binding is still active.
 * @returns Whether a new action or result can use this scope.
 */
function scopeCurrent(element: HTMLElement, current: () => boolean) {
  try {
    return element.isConnected && current();
  } catch {
    return false;
  }
}

class NotesSession {
  private controls: NotesControls;
  private query = "";
  private offset = 0;
  private revision = 0;
  private opening = 0;
  private active = true;
  private loading = false;
  private pending: AbortController | undefined;
  private hits: Hit[] = [];

  constructor(
    private element: HTMLElement,
    private options: Options,
  ) {
    this.controls = notesControls(element);
    this.bind();
  }

  private owns() {
    return (
      this.active &&
      !this.element.hidden &&
      scopeCurrent(this.element, this.options.current)
    );
  }

  private bind() {
    const { form, input, clear, previous, next, retry } = this.controls;
    form.onsubmit = (event) => {
      event.preventDefault();
      if (!this.owns()) return;
      return this.submit(input.value);
    };
    clear.onclick = () => {
      if (!this.owns()) return;
      input.value = "";
      input.focus();
      return this.submit("");
    };
    previous.onclick = () => {
      if (!this.owns() || this.loading || previous.disabled) return;
      return this.load(this.offset - pageSize);
    };
    next.onclick = () => {
      if (!this.owns() || this.loading || next.disabled) return;
      return this.load(this.offset + pageSize);
    };
    retry.onclick = () => {
      if (!this.owns() || this.loading || retry.hidden) return;
      return this.load(this.offset);
    };
  }

  private submit(query: string) {
    this.query = query;
    return this.load(0);
  }

  refresh() {
    if (!this.owns()) return;
    return this.load(0);
  }

  dispose() {
    this.active = false;
    ++this.revision;
    ++this.opening;
    this.pending?.abort();
    this.pending = undefined;
    this.loading = false;
    this.query = "";
    this.offset = 0;
    const { form, input, clear, status, retry, previous, next } = this.controls;
    input.value = "";
    status.textContent = "";
    form.onsubmit =
      clear.onclick =
      retry.onclick =
      previous.onclick =
      next.onclick =
        null;
    this.clearHits();
    this.element.replaceChildren();
  }

  private clearHits() {
    for (const { button } of this.hits) button.onclick = null;
    this.hits = [];
    this.controls.results.replaceChildren();
  }

  private setPaging(more = false) {
    const { pagination, previous, next, retry } = this.controls;
    this.loading = false;
    for (const button of [previous, next, retry])
      button.setAttribute(ariaDisabled, "false");
    previous.disabled = this.offset === 0;
    next.disabled = !more;
    pagination.hidden = previous.disabled && next.disabled;
  }

  private beginLoad(offset: number, keepHits: boolean) {
    const revision = ++this.revision;
    ++this.opening;
    this.pending?.abort();
    this.pending = new AbortController();
    const signal = this.pending.signal;
    const query = this.query;
    this.offset = offset;
    const { status, retry, previous, next, results } = this.controls;
    if (!keepHits) this.clearHits();
    for (const { button } of this.hits)
      button.setAttribute(ariaDisabled, "true");
    results.setAttribute("aria-busy", "true");
    status.textContent = "Searching local notes…";
    this.loading = true;
    for (const button of [previous, next, retry])
      button.setAttribute(ariaDisabled, "true");
    const current = () =>
      this.owns() &&
      revision === this.revision &&
      query === this.query &&
      !signal.aborted;
    return { revision, query, signal, current };
  }

  private paint(page: NotePage, revision: number) {
    const focused = this.hits.find(
      ({ button }) => button === document.activeElement,
    );
    const { nodes, hits } = groupNotes(page.rows, (hit) =>
      this.open(hit, revision),
    );
    const controlFocused = this.controlFocused();
    this.clearHits();
    this.hits = hits;
    const { results, input, status, retry } = this.controls;
    results.replaceChildren(...nodes);
    results.setAttribute("aria-busy", "false");
    this.setPaging(page.more);
    status.textContent = pageNotice(page, this.offset, this.query);
    retry.hidden = !page.partial;
    if (focused) focusPassage(matchingHit(hits, focused) ?? input);
    else if (controlFocused) focusPassage(hits[0]?.button ?? input);
  }

  private controlFocused() {
    const { previous, next, retry } = this.controls;
    return [previous, next, retry].some(
      (button) => button === document.activeElement,
    );
  }

  private failure(notice: string, retryable: boolean) {
    const { results, status, retry, input } = this.controls;
    const focused =
      this.hits.some(({ button }) => button === document.activeElement) ||
      this.controlFocused();
    this.clearHits();
    results.setAttribute("aria-busy", "false");
    status.textContent = notice;
    retry.hidden = !retryable;
    this.setPaging();
    if (focused) input.focus();
  }

  private async load(offset: number, keepHits = false): Promise<void> {
    const { revision, query, signal, current } = this.beginLoad(
      offset,
      keepHits,
    );
    const { database, binding } = this.options;
    try {
      const page = await searchNotesInWorker(
        { database, binding, query, offset },
        this.element,
        signal,
        current,
      );
      if (!current()) return;
      if (page === undefined) {
        this.failure(invalid, false);
        return;
      }
      if (!validPage(page)) throw Error(searchUnavailable);
      if (!page.rows.length && offset > 0) {
        await this.load(offset - pageSize, keepHits);
        return;
      }
      this.paint(page, revision);
    } catch {
      if (current()) this.failure(searchUnavailable, true);
    }
  }

  private async open(hit: Hit, revision: number) {
    const liveRow = () =>
      this.owns() &&
      revision === this.revision &&
      hit.button.isConnected &&
      this.hits.includes(hit);
    if (!liveRow()) return;
    const opening = ++this.opening;
    const current = () => liveRow() && opening === this.opening;
    const failed = () => {
      if (!current()) return;
      ++this.opening;
      this.controls.status.textContent = passageUnavailable;
    };
    this.controls.status.textContent = "Opening passage…";
    try {
      const opened = await this.options.openPassage({
        ref: hit.row.ref,
        id: hit.row.highlight.id,
        current,
        restoreFocus: () => {
          if (!current()) return;
          focusPassage(hit.button);
          void this.load(this.offset, true);
        },
      });
      if (!opened) failed();
    } catch {
      failed();
    }
  }
}

/** Own the device-local Notes search and browsing surface for one Folio reader.
 * @param options - Selected database and immutable binding, live ownership predicate and exact passage opener.
 * @param options.database - Local IndexedDB database name.
 * @param options.binding - Confirmed replica identity for every worker request.
 * @param options.current - Synchronous guard for this owning library view.
 * @param options.openPassage - Opens an exact verified highlight and restores the retained list on return.
 * @returns Retained hidden section; show starts the first page, hide clears its session, and refresh restarts the visible query.
 */
export function notesShelf(options: Options) {
  const element = document.createElement("section");
  element.className = "folio-notes";
  element.setAttribute("aria-label", "Local notes");
  element.hidden = true;
  let session: NotesSession | undefined;
  return {
    element,
    show() {
      if (session || !scopeCurrent(element, options.current)) return;
      element.hidden = false;
      session = new NotesSession(element, options);
      return session.refresh();
    },
    hide() {
      session?.dispose();
      session = undefined;
      element.hidden = true;
    },
    refresh() {
      return session?.refresh();
    },
  };
}
