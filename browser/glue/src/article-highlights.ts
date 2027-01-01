import type {
  articleHighlightStore,
  Highlight,
} from "./article-highlight-store";

import {
  LocalHighlights,
  type Passage,
  exceedsFieldLimit,
  selectionLimitMessage,
} from "./article-highlights-state";
import { articleHighlightsList } from "./article-highlights-list";
import { connectHighlights } from "./article-annotation-reader";
import { highlightDownload } from "./highlight-download";
import { highlightSelectionAction } from "./highlight-selection-action";
import type { ReadingNavigation } from "./reading-position";

type Store = ReturnType<typeof articleHighlightStore>;
type Scope = {
  annotations?: Parameters<typeof connectHighlights>[0];
  host: HTMLElement;
  title: string;
  current: () => boolean;
  open: (guard: () => void) => Store;
};

/** Reject an opening if its canonical node has been replaced or its identity retired.
 * @param body - Original single-text viewport.
 * @param navigation - Navigation bound to the original verified plaintext.
 * @param current - Selected article and replica liveness fence.
 * @returns A predicate for reads, commits and native event handlers.
 */
function openingActive(
  body: HTMLElement,
  navigation: ReadingNavigation,
  current: () => boolean,
) {
  const node = body.firstChild;
  const { text } = navigation;
  return () =>
    current() &&
    navigation.text === text &&
    body.isConnected &&
    node instanceof Text &&
    node.data === text &&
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

/** Verify the literal excerpt and its scalar boundaries against the original plaintext.
 * @param text - Immutable article for this reader opening.
 * @param passage - Coordinates supplied by the summary.
 * @returns Whether the entire requested span exists exactly as supplied.
 */
function exactPassage(text: string, passage: Passage) {
  const { start, end, quote } = passage;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > text.length ||
    typeof quote !== "string" ||
    /^\p{White_Space}*$/u.test(quote)
  )
    return false;
  let index = 0;
  let units = 0;
  let from = 0;
  for (const scalar of text) {
    if (index === start) from = units;
    units += scalar.length;
    if (++index === end) return text.slice(from, units) === quote;
  }
  return false;
}

type View = ReturnType<typeof articleHighlightsList>;
type Source = { text: string; active: () => boolean };

/** Bind exact summary actions to the same state and owner as native highlights.
 * @param source - Immutable text and scope fence.
 * @param state - Checked local state for this article opening.
 * @param view - List and draft owner for this article opening.
 * @returns An explicit action which never consults the browser selection.
 */
function summaryAction(source: Source, state: LocalHighlights, view: View) {
  return async (span: Passage, kind: "highlight" | "note"): Promise<string> => {
    if (!source.active()) return "This article opening has changed.";
    const passage = { ...span };
    if (!["highlight", "note"].includes(kind)) return "Unknown passage action.";
    if (!exactPassage(source.text, passage))
      return "This passage no longer matches the article.";
    if (exceedsFieldLimit(passage.quote)) return selectionLimitMessage;
    const reason = state.blocked() || view.draftResponse(passage, kind);
    if (reason) return reason;
    if (kind === "highlight") return state.add(passage, view.update);
    const rows = await state.read(true);
    if (!source.active()) return "This article opening has changed.";
    if (!Array.isArray(rows))
      return "Refresh highlights before making another change.";
    view.update(rows);
    return state.blocked() || view.openNote(passage);
  };
}

/** Connect local highlights to the exact existing reader opening and navigation.
 * @param body - Immutable single-text article viewport.
 * @param navigation - Bound scalar navigation for this body.
 * @param scope - Reader panel, selected-scope guard and guarded store factory.
 * @returns Cleanup for this opening with a scoped action for exact summary passages.
 */
export function articleHighlights(
  body: HTMLElement,
  navigation: ReadingNavigation,
  scope: Scope,
) {
  const current = openingActive(body, navigation, scope.current);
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
  const save = summaryAction({ text: navigation.text, active }, state, view);
  const stopSelection = highlightSelectionAction(body, {
    text: navigation.text,
    active,
    add: (passage) => save(passage, "highlight"),
  });
  onStop(() => {
    sync?.stop();
    stopSelection();
    state.stop();
    view.stop();
  });
  void refresh(true);
  return Object.assign(stop, { save });
}
