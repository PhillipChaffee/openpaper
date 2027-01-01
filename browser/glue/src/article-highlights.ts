import type {
  Highlight,
  HighlightAction,
  articleHighlightStore,
} from "./article-highlight-store";
import { articleHighlightsList } from "./article-highlights-list";
import { connectHighlights } from "./article-annotation-reader";
import { highlightDownload } from "./highlight-download";
import { highlightSelectionAction } from "./highlight-selection-action";
import {
  paintHighlights,
  type selectedPassage,
} from "./reading-highlight-selection";
import type { ReadingNavigation } from "./reading-position";

type Store = ReturnType<typeof articleHighlightStore>;
type Scope = {
  annotations?: Parameters<typeof connectHighlights>[0];
  host: HTMLElement;
  title: string;
  current: () => boolean;
  open: (guard: () => void) => Store;
};
type Passage = NonNullable<ReturnType<typeof selectedPassage>>;
const pendingMessage = "Highlights are loading or saving. Try again shortly.";
const refreshMessage = "Refresh highlights before making another change.";
const duplicateMessage =
  "Already highlighted. Open Highlights and notes to edit it.";
const fieldLimit = 16_384;
const selectionLimitMessage =
  "Select a shorter passage of 16,384 UTF-8 bytes or fewer.";
const noteLimitMessage = "Shorten the note to 16,384 UTF-8 bytes or fewer.";

/** Translate only the two recoverable transition errors emitted by Wasm.
 * @param error - Rejection from a local operation.
 * @returns Safe guidance when the stored image remains valid.
 */
function limitMessage(error: unknown) {
  if (error === "Highlight count limit")
    return "This article has reached its highlight limit. Remove a highlight to add another.";
  if (error === "Highlight byte limit")
    return "This article has no room for that change. Shorten a note or remove a highlight.";
  return undefined;
}

/** Give immediate guidance for a known individual field limit before the Rust transition.
 * @param text - Literal note or selected passage.
 * @returns Whether the UTF-8 encoding exceeds the model's field size limit.
 */
function exceedsFieldLimit(text: string) {
  return new TextEncoder().encode(text).length > fieldLimit;
}

/** Reject an opening if its canonical node has been replaced or its identity retired.
 * @param body - Original single-text viewport.
 * @param text - Immutable verified plaintext.
 * @param current - Selected article and replica liveness fence.
 * @returns A predicate for reads, commits and native event handlers.
 */
function openingActive(
  body: HTMLElement,
  text: string,
  current: () => boolean,
) {
  const node = body.firstChild;
  return () =>
    current() &&
    body.isConnected &&
    !!node &&
    body.firstChild === node &&
    body.childNodes.length === 1 &&
    body.textContent === text;
}

/** Navigate deliberately to a saved scalar passage with a useful keyboard focus target.
 * @param body - Original article viewport.
 * @param navigation - The existing reader navigation and canonical geometry.
 * @param row - Checked saved excerpt.
 */
function jump(
  body: HTMLElement,
  navigation: ReadingNavigation,
  row: Highlight,
) {
  navigation.seek(row.start);
  body.focus({ preventScroll: true });
  body.scrollIntoView({ block: "nearest" });
}

/** Identify the existing saved range without confusing repeated words in the source.
 * @param rows - Last successfully checked image.
 * @param passage - Current native selection's scalar coordinates.
 * @returns Whether the exact range already exists.
 */
function duplicate(rows: Highlight[], passage: Passage) {
  return rows.some(
    (row) => row.start === passage.start && row.end === passage.end,
  );
}

/** Save one deliberate native selection and report only a committed result.
 * @param passage - Verified scalar coordinates for this particular click.
 * @param state - Local checked image and mutation guard.
 * @param update - Publish the latest saved rows to the active disclosure.
 * @returns Visible confirmation or safe retry guidance.
 */
async function addPassage(
  passage: Passage,
  state: LocalHighlights,
  update: (rows: Highlight[]) => void,
) {
  if (exceedsFieldLimit(passage.quote)) return selectionLimitMessage;
  const preparation = state.prepareAdd(passage, update);
  const message =
    typeof preparation === "string" ? preparation : await preparation;
  if (message) return message;
  const result = await state.change({
    op: "add",
    id: "annotation:" + crypto.randomUUID(),
    start: passage.start,
    end: passage.end,
    note: "",
  });
  if (typeof result === "string") return result;
  if (!result)
    return "Could not save highlight. Refresh highlights before retrying.";
  update(result);
  return "Highlight saved on this device.";
}

/** Retire marks and controls on the first failed ownership check.
 * @param body - Original article viewport.
 * @param current - Guard for this exact article opening.
 * @returns Shared check, explicit cleanup and registration for the mounted controls.
 */
function watchOpening(body: HTMLElement, current: () => boolean) {
  let stopped = false;
  let cleanup: (() => void) | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    cleanup?.();
  };
  const active = () => {
    if (!stopped && !current()) stop();
    return !stopped;
  };
  const observer = new MutationObserver(active);
  observer.observe(body, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  const onStop = (retire: () => void) => {
    if (stopped) retire();
    else cleanup = retire;
  };
  return { active, stop, onStop };
}

/** Connect local highlights to the exact existing reader opening and navigation.
 * @param body - Immutable single-text article viewport.
 * @param navigation - Bound scalar navigation for this body.
 * @param scope - Reader panel, selected-scope guard and guarded store factory.
 * @returns Cleanup for notes, selection actions and only this opening's marks.
 */
export function articleHighlights(
  body: HTMLElement,
  navigation: ReadingNavigation,
  scope: Scope,
) {
  const current = openingActive(body, navigation.text, scope.current);
  const { active, stop, onStop } = watchOpening(body, current);
  const guard = () => {
    if (!active()) throw Error("Article opening changed");
  };
  const open = () => scope.open(guard);
  const download = highlightDownload(
    { exportNotes: (title, format) => open().exportNotes(title, format) },
    scope.title,
    active,
  );
  const view = articleHighlightsList(scope.host, {
    jump: (row) => {
      jump(body, navigation, row);
    },
    change: (action) => state.change(action),
    refresh: () => refresh(),
    active,
  });
  view.panel.append(download.panel);
  const state = new LocalHighlights(navigation, {
    active,
    open,
    download,
    changed: () => sync?.changed(),
    report: (message) => {
      view.status.textContent = message;
    },
  });
  const { sync, refresh } = connectHighlights(scope.annotations, view, {
    text: navigation.text,
    current: active,
    read: state.read.bind(state),
    repaint: state.repaint.bind(state),
  });
  const stopSelection = highlightSelectionAction(body, {
    text: navigation.text,
    active,
    add: (passage) =>
      addPassage(passage, state, (rows) => {
        if (active()) view.update(rows);
      }),
  });
  onStop(() => {
    sync?.stop();
    stopSelection();
    state.stop();
    view.stop();
  });
  void refresh(true);
  return stop;
}

type StateOptions = {
  active: () => boolean;
  open: () => Store;
  changed: () => void;
  download: ReturnType<typeof highlightDownload>;
  report: (message: string) => void;
};

/** Serialize checked reads and writes, updating marks only after successful storage. */
class LocalHighlights {
  private rows: Highlight[] = [];
  private ready = false;
  private busy = false;
  private waiting: ((rows: Highlight[]) => void) | undefined;
  private clear = () => {};

  private readonly navigation: ReadingNavigation;
  private readonly options: StateOptions;

  constructor(navigation: ReadingNavigation, options: StateOptions) {
    this.navigation = navigation;
    this.options = options;
  }

  private blocked() {
    return this.busy ? pendingMessage : !this.ready ? refreshMessage : "";
  }

  private async run(
    operation: () => Promise<Highlight[]>,
    messages: { pending: string; success: string; failure: string },
  ) {
    const { active, report } = this.options;
    if (!active()) return undefined;
    if (this.busy) {
      report(pendingMessage);
      return undefined;
    }
    this.busy = true;
    report(messages.pending);
    try {
      const latest = await operation();
      if (!active()) return undefined;
      this.rows = latest;
      this.ready = true;
      this.clear();
      this.clear = paintHighlights(this.navigation, latest);
      this.options.download.present(latest.length > 0);
      report(messages.success);
      return latest;
    } catch (error) {
      if (!active()) return undefined;
      const limit = limitMessage(error);
      if (!limit) this.ready = false;
      report(limit ?? messages.failure);
      return limit;
    } finally {
      this.busy = false;
      if (this.waiting) this.repaint(this.waiting);
    }
  }

  repaint(update: (rows: Highlight[]) => void) {
    if (this.busy) {
      this.waiting = update;
      return;
    }
    this.waiting = undefined;
    void this.read(true).then((rows) => {
      if (Array.isArray(rows) && this.options.active()) update(rows);
    });
  }

  read(initial: boolean) {
    return this.run(() => this.options.open().read(), {
      pending: "Loading highlights…",
      success: initial ? "" : "Highlights refreshed. Review any unsaved draft.",
      failure:
        "Could not load highlights. Use Refresh highlights to try again.",
    });
  }

  change(action: HighlightAction) {
    if (action.op === "edit" && exceedsFieldLimit(action.note)) {
      if (this.options.active()) this.options.report(noteLimitMessage);
      return Promise.resolve(undefined);
    }
    const reason = this.blocked();
    if (reason) {
      if (this.options.active()) this.options.report(reason);
      return Promise.resolve(undefined);
    }
    return this.run(
      async () => {
        const rows = await this.options.open().change(action);
        this.options.changed();
        return rows;
      },
      {
        pending: "Saving changes…",
        success: "Changes saved on this device.",
        failure:
          "Could not save highlights. Your changes may be out of date. Use Refresh highlights before retrying.",
      },
    );
  }

  prepareAdd(passage: Passage, update: (rows: Highlight[]) => void) {
    const reason = this.blocked();
    if (reason) return reason;
    if (!duplicate(this.rows, passage)) return "";
    return this.recheckDuplicate(passage, update);
  }

  private async recheckDuplicate(
    passage: Passage,
    update: (rows: Highlight[]) => void,
  ) {
    const latest = await this.read(false);
    if (!Array.isArray(latest)) return refreshMessage;
    update(latest);
    return duplicate(latest, passage) ? duplicateMessage : "";
  }

  stop() {
    this.options.download.stop();
    this.clear();
    this.clear = () => {};
    this.rows = [];
  }
}
