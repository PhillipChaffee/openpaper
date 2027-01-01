import {
  passagePlace,
  passageReturn,
  restorePassage,
  type PassagePlace,
} from "./notes-shelf-place";
import type { Binding } from "./confirmed";
import { searchNotesInWorker, type NotePage } from "./notes-library-client";
import {
  groupNotes,
  matchingHit,
  notesControls,
  pageNotice,
  pageSize,
  focusPassage,
  focusedPagingControl,
  preserveControlFocus,
  scopeCurrent,
  validPage,
  type NotesControls,
  type PassageKey,
} from "./notes-shelf-elements";

export type NotesPassageRequest = PassageKey & {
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
type FocusOrigin = { button: HTMLButtonElement; revision: number };

const searchUnavailable = "Offline notes are unavailable. Try again.";
const passageUnavailable =
  "This passage is unavailable offline. Try opening it again or search again.";
const invalid =
  "Invalid search. Enter words or double-quoted phrases (up to 32 words and 1024 UTF-8 bytes).";
const ariaDisabled = "aria-disabled";

class NotesSession {
  private controls: NotesControls;
  private readonly returnFocus: ReturnType<typeof passageReturn>;
  private query = "";
  private offset = 0;
  private revision = 0;
  private opening = 0;
  private active = true;
  private loading = false;
  private focusRevision = 0;
  private pending: AbortController | undefined;
  private hits: Hit[] = [];

  private readonly element: HTMLElement;
  private readonly options: Options;

  constructor(element: HTMLElement, options: Options) {
    this.element = element;
    this.options = options;
    this.controls = notesControls(element);
    this.returnFocus = passageReturn(this.controls.status);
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
    for (const button of [previous, next, retry])
      button.onblur = () => {
        ++this.focusRevision;
      };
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
      return this.loadPage(this.offset - pageSize, previous);
    };
    next.onclick = () => {
      if (!this.owns() || this.loading || next.disabled) return;
      return this.loadPage(this.offset + pageSize, next);
    };
    retry.onclick = () => {
      if (!this.owns() || this.loading || retry.hidden) return;
      return this.loadPage(this.offset, retry);
    };
  }

  private submit(query: string) {
    this.returnFocus.cancel();
    this.query = query;
    return this.load(0);
  }

  private loadPage(offset: number, button: HTMLButtonElement) {
    const origin =
      document.activeElement === button
        ? { button, revision: this.focusRevision }
        : undefined;
    this.returnFocus.cancel();
    return this.load(offset, origin);
  }

  refresh() {
    if (!this.owns()) return;
    const focused = this.hits.find(
      ({ button }) => button === document.activeElement,
    );
    return this.load(0, undefined, focused && passagePlace(focused));
  }

  dispose() {
    this.active = false;
    this.returnFocus.cancel();
    this.controls.status.onblur = null;
    ++this.revision;
    ++this.opening;
    this.pending?.abort();
    this.pending = undefined;
    this.query = "";
    const { form, input, clear, status, retry, previous, next } = this.controls;
    input.value = "";
    status.textContent = "";
    form.onsubmit =
      clear.onclick =
      retry.onclick =
      previous.onclick =
      next.onclick =
        null;
    previous.onblur = next.onblur = retry.onblur = null;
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

  private beginLoad(offset: number, place?: PassagePlace) {
    const revision = ++this.revision;
    ++this.opening;
    this.pending?.abort();
    this.pending = new AbortController();
    const signal = this.pending.signal;
    const query = this.query;
    this.offset = offset;
    const { status, retry, previous, next, results } = this.controls;
    this.clearHits();
    results.setAttribute("aria-busy", "true");
    status.textContent = "Searching local notes…";
    this.loading = true;
    for (const button of [previous, next, retry])
      button.setAttribute(ariaDisabled, "true");
    if (place) this.returnFocus.wait(place);
    const current = () =>
      this.owns() &&
      revision === this.revision &&
      query === this.query &&
      !signal.aborted;
    return { revision, query, signal, current };
  }

  private paint(page: NotePage, revision: number, origin?: FocusOrigin) {
    const place = this.returnFocus.take();
    const { nodes, hits } = groupNotes(page.rows, (hit) =>
      this.open(passagePlace(hit), revision),
    );
    const control = focusedPagingControl(this.controls);
    const initiating =
      origin &&
      control === origin.button &&
      this.focusRevision === origin.revision;
    this.hits = hits;
    const { results, input, status, retry } = this.controls;
    results.replaceChildren(...nodes);
    results.setAttribute("aria-busy", "false");
    this.setPaging(page.more);
    status.textContent = pageNotice(page, this.offset, this.query);
    retry.hidden = !page.partial;
    if (place) restorePassage(hits, input, place);
    else if (initiating) focusPassage(hits[0]?.button ?? input);
    else preserveControlFocus(this.controls, control);
  }

  private failure(notice: string, retryable: boolean) {
    const { results, status, retry, input } = this.controls;
    const place = this.returnFocus.take();
    const control = focusedPagingControl(this.controls);
    this.clearHits();
    results.setAttribute("aria-busy", "false");
    status.textContent = notice;
    retry.hidden = !retryable;
    this.setPaging();
    if (place) focusPassage(input);
    else preserveControlFocus(this.controls, control);
  }

  private async load(
    offset: number,
    origin?: FocusOrigin,
    place?: PassagePlace,
  ): Promise<void> {
    const { revision, query, signal, current } = this.beginLoad(offset, place);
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
        await this.load(offset - pageSize, origin);
        return;
      }
      this.paint(page, revision, origin);
    } catch {
      if (current()) this.failure(searchUnavailable, true);
    }
  }

  private async open(place: PassagePlace, revision: number) {
    if (
      !this.owns() ||
      revision !== this.revision ||
      !matchingHit(this.hits, place)?.isConnected
    )
      return;
    const opening = ++this.opening;
    const ownsOpening = () => this.owns() && opening === this.opening;
    let mounted = false;
    const current = () =>
      ownsOpening() &&
      (mounted || !!matchingHit(this.hits, place)?.isConnected);
    const failed = () => {
      if (!current()) return;
      ++this.opening;
      this.controls.status.textContent = passageUnavailable;
    };
    this.controls.status.textContent = "Opening passage…";
    try {
      const opened = await this.options.openPassage({
        ref: place.ref,
        id: place.id,
        current,
        restoreFocus: () => {
          if (!current()) return;
          void this.load(this.offset, undefined, place);
        },
      });
      mounted = opened;
      if (!opened) failed();
      else if (opening === this.opening) this.clearHits();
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
