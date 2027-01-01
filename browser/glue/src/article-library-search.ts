import type { ManualTagLookup, TagLookup } from "./article-library-panels";
import { label } from "./reading-controls";
import type { ArticleSnapshot } from "./resources";
import type { searchInWorker } from "./article-search-client";
import type { articleLibraryRows } from "./article-library";

/**
 * Build the keyboard-accessible search controls once per selected reader.
 * @returns Search form, input, clear button and live status region.
 */
export function searchControls() {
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

type SearchControls = ReturnType<typeof searchControls>;
type SearchPhase = "idle" | "searching" | "results" | "invalid" | "unavailable";

/** Distinguish the visible results from the total confirmed library count.
 * @param phase - State of the current submitted query, if any.
 * @param visible - The intersection of the selected lifecycle and matching IDs.
 * @param visible.count - Rows visible under both filters.
 * @param visible.scope - Collection label when archive is relevant to the view.
 * @returns Text for the reader's live status region.
 */
function searchNotice(
  phase: SearchPhase,
  visible: { count: number; scope: string | undefined },
) {
  if (phase === "searching") return "Searching offline articles…";
  if (phase === "invalid")
    return 'Invalid search. Try harbor or put a phrase in double quotes, as in title:"summer reading". Use up to 32 terms and 1,024 UTF-8 bytes. See Search tips in Library settings.';
  if (phase === "unavailable") return "Offline search is unavailable.";
  if (phase === "idle" && visible.scope === undefined) return "";
  const suffix = visible.scope === undefined ? "" : ` in ${visible.scope}`;
  if (phase === "results" && !visible.count)
    return `No matching offline articles${suffix}.`;
  const kind = phase === "results" ? " matching" : "";
  return `${String(visible.count)}${kind} ${visible.count === 1 ? "article" : "articles"}${suffix}.`;
}

type SearchView = {
  unfiltered: () => boolean;
  tags?: { verify: () => void } | undefined;
  archive?: { refresh: () => Promise<void> } | undefined;
  panel: HTMLElement;
  selection?:
    | {
        currentRevision: () => number | undefined;
        verify: (phase: "checking" | "ready" | "failed") => void;
        render: () => void;
        leave: () => void;
      }
    | undefined;
  library: ReturnType<typeof articleLibraryRows>;
  controls: SearchControls;
  reconcile: (
    snapshot: ArticleSnapshot,
    hideNew: boolean,
    names: TagLookup,
  ) => Promise<void> | void;
  readList: () => Promise<ArticleSnapshot>;
};
type Find = (
  query: string,
  signal: AbortSignal,
) => ReturnType<typeof searchInWorker>;

/** Read and reconcile a fresh unfiltered snapshot under the current view revision.
 * @param view - Selected reader and its authoritative summary reader.
 * @param current - Predicate rejecting superseded async results.
 * @param options - Post-read rendering and optional label refresh.
 * @param options.render - Reapply lifecycle visibility to the reconciled rows.
 * @param options.names - Label lookup permitted for this snapshot.
 */
async function readUnfiltered(
  view: SearchView,
  current: () => boolean,
  options: {
    render: () => void;
    names: TagLookup;
  },
) {
  try {
    const snapshot = await view.readList();
    if (!current()) return;
    const updating = view.reconcile(snapshot, false, options.names);
    options.render();
    view.selection?.verify("ready");
    await updating;
  } catch {
    if (!current()) return;
    view.selection?.verify("failed");
    view.tags?.verify();
    void view.archive?.refresh();
    view.library.unavailable();
  }
}

/** Bind the explicit submit and clear actions to the same search.
 * @param view - Reader owning the search and lifecycle controls.
 * @param apply - Replace the submitted query and refresh visible rows.
 * @param handlers - Current query and render callbacks.
 * @param handlers.submitted - Current trimmed query before the next input event.
 * @param handlers.render - Reapply lifecycle filters to the existing results.
 */
function bindSearch(
  view: SearchView,
  apply: (value: string) => Promise<void>,
  handlers: { submitted: () => string; render: () => void },
) {
  const { form, input, clear } = view.controls;
  const { submitted, render } = handlers;
  view.library.lifecycle.onchange = () => {
    view.selection?.leave();
    view.library.syncLifecycle();
    render();
  };
  input.oninput = () => (submitted() && !input.value ? apply("") : undefined);
  form.onsubmit = (event) => {
    event.preventDefault();
    return apply(input.value.trim());
  };
  clear.onclick = () => {
    input.value = "";
    input.focus();
    return apply("");
  };
}

/** Capture the live library before the download begins.
 * @param view - Mounted reader and its navigation revision.
 * @param query - Submitted text filter at the instant of the click.
 * @param signal - Click lifetime across connectivity transitions.
 * @returns Scoped label lookup for the original view.
 */
function captureLookup(
  view: SearchView,
  query: string,
  signal: AbortSignal,
): ManualTagLookup {
  const revision = view.selection?.currentRevision();
  const allowOffline =
    revision !== undefined && !query && !navigator.onLine && view.unfiltered();
  return {
    signal,
    allowOffline,
    current: () =>
      revision !== undefined &&
      revision === view.selection?.currentRevision() &&
      (!allowOffline || view.unfiltered()),
  };
}

/** Fence the current snapshot as well as the originating click.
 * @param manual - Captured click state, if this read was explicitly requested.
 * @param current - Snapshot liveness during search and label transport.
 * @param refresh - Whether a background repaint retries unresolved labels.
 * @returns Name lookup for this snapshot.
 */
function lookupForRead(
  manual: ManualTagLookup | undefined,
  current: () => boolean,
  refresh: boolean,
): TagLookup {
  if (!manual) return refresh ? "refresh" : "lookup";
  return { ...manual, current: () => current() && manual.current() };
}

/** Own search and lifecycle selection for a single verified library view.
 * @param view - Scoped reader, list controls and snapshot reconciliation callback.
 * @param find - Read matching IDs and summaries from a selected checkpoint.
 * @returns Read callback and a way to repaint counts without another search.
 */
export function articleSearch(view: SearchView, find: Find) {
  const { panel, library, controls, reconcile } = view;
  const { notice } = controls;
  let query = "";
  let matches: Set<string> | undefined;
  let phase: SearchPhase = "idle";
  let revision = 0;
  let pending: AbortController | undefined;
  const render = () => {
    notice.className = phase === "invalid" ? "article-search-invalid" : "";
    notice.textContent = searchNotice(phase, library.filter(matches));
    view.selection?.render();
  };
  const search = async (refresh = false, manual?: ManualTagLookup) => {
    const now = ++revision;
    pending?.abort();
    const current = () => panel.isConnected && now === revision;
    const names = lookupForRead(manual, current, refresh);
    view.selection?.verify("checking");
    if (!query) {
      matches = undefined;
      phase = "idle";
      render();
      return readUnfiltered(view, current, { render, names });
    }
    phase = "searching";
    render();
    pending = new AbortController();
    try {
      const result = await find(query, pending.signal);
      if (!current()) return;
      const updating = result && reconcile(result, true, names);
      matches = new Set(result?.matches);
      phase = result ? "results" : "invalid";
      render();
      if (result) {
        view.selection?.verify("ready");
        return await updating;
      }
    } catch {
      if (!current()) return;
      matches = new Set();
      phase = "unavailable";
      render();
    }
    view.selection?.verify("failed");
    // Notes still needs the newly downloaded source rows after a failed article query.
    if (refresh) return readUnfiltered(view, current, { render, names });
  };
  const apply = (next: string) => {
    view.selection?.leave();
    if (next !== query && next) matches = new Set();
    query = next;
    return search();
  };
  bindSearch(view, apply, { submitted: () => query, render });
  const capture = (signal: AbortSignal) => captureLookup(view, query, signal);
  return { search, render, capture };
}
