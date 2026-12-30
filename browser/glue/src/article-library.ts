import {
  titleOrder,
  type ArticleSummary,
  type ArticleSnapshot,
} from "./resources";
import { folderFilter, option } from "./folder-filter";
import type { searchInWorker } from "./article-search-client";

export type LibraryRow = {
  row: HTMLElement;
  summary: ArticleSummary;
  update: (summary: ArticleSummary) => void;
};

/**
 * Provide a native keyboard-accessible choice scoped to the selected library.
 * @param title - Accessible caption for the selector.
 * @param choices - Stable option values and display names.
 * @returns Labeled selector with its first option selected.
 */
function choiceControl(
  title: string,
  choices: readonly (readonly [string, string])[],
) {
  const caption = document.createElement("label");
  caption.textContent = title;
  caption.className = "article-order";
  const select = document.createElement("select");
  for (const [value, text] of choices) {
    select.append(option(value, text));
  }
  select.value = choices[0]?.[0] ?? "";
  caption.append(select);
  return { caption, select };
}

/**
 * Move existing elements as needed and preserve focus on any moved control.
 * @param rows - Original list element.
 * @param entries - Rows and titles in feed order.
 * @param order - Selected display order.
 */
function orderRows(rows: HTMLElement, entries: LibraryRow[], order: string) {
  let ordered = entries.map(({ row }) => row);
  if (order === "recent") ordered.reverse();
  if (order === "title") {
    const indices = titleOrder(entries.map(({ summary }) => summary.title));
    ordered = Array.from(indices, (index) => ordered[index]).filter(
      (row) => row !== undefined,
    );
  }
  const focused = document.activeElement;
  if (ordered.every((row, index) => rows.children[index] === row)) return;
  rows.replaceChildren(...ordered);
  if (focused && focused instanceof HTMLElement && rows.contains(focused))
    focused.focus();
}

const sections = new Map<string, ArticleSummary["lifecycle"]>([
  ["inbox", "Inbox"],
  ["archive", "Archived"],
  ["trash", "Trashed"],
]);
const scopes = new Map([
  ["inbox", "Inbox"],
  ["archive", "Archive"],
  ["all", "Inbox and Archive"],
  ["trash", "Trash"],
]);

/** Hide nonmatching rows and preserve a visible keyboard target across updates.
 * @param entries - Confirmed rows in their original record order.
 * @param criteria - Submitted search matches and selected lifecycle mode.
 * @param criteria.mode - Selected collection's option value.
 * @param criteria.matches - Search result IDs when a query is active.
 * @param criteria.inFolder - Whether the article belongs in the selected folder.
 * @param input - Search field for fallback focus.
 * @returns Count of currently visible rows.
 */
function filterRows(
  entries: Iterable<LibraryRow>,
  criteria: {
    mode: string;
    matches: Set<string> | undefined;
    inFolder: (folder: string | null) => boolean;
  },
  input: HTMLInputElement,
) {
  let count = 0;
  for (const { row, summary } of entries) {
    const hide =
      !(criteria.mode === "all"
        ? summary.lifecycle !== "Trashed"
        : sections.get(criteria.mode) === summary.lifecycle) ||
      !criteria.inFolder(summary.folder) ||
      (!!criteria.matches && !criteria.matches.has(summary.id));
    if (
      hide &&
      !row.hidden &&
      row.isConnected &&
      input.isConnected &&
      row.contains(document.activeElement)
    )
      input.focus();
    row.hidden = hide;
    if (!hide) count++;
  }
  return count;
}

/** Own the lifecycle selector and apply it to the current confirmed rows.
 * @param displayed - Stable rows and their latest verified metadata.
 * @param input - Visible fallback if the selector or a row becomes hidden.
 * @param folder - The independent folder selector.
 * @returns Collection selector and combined visibility callback.
 */
function lifecycleControl(
  displayed: Map<string, LibraryRow>,
  input: HTMLInputElement,
  folder: ReturnType<typeof folderFilter>,
) {
  const lifecycle = choiceControl("Show articles", [
    ["inbox", "Inbox"],
    ["archive", "Archive"],
    ["all", "All"],
  ]);
  lifecycle.select.id = "article-lifecycle-filter";
  lifecycle.caption.hidden = true;
  const liveOptions = Array.from(lifecycle.select.children);
  const count = document.createElement("p");
  count.setAttribute("role", "status");
  count.hidden = true;
  const filter = (matches?: Set<string>) => {
    const mode = lifecycle.select.value;
    const entries = [...displayed.values()];
    const hasArchive = entries.some(
      ({ summary }) => summary.lifecycle === "Archived",
    );
    const trashed = entries.filter(
      ({ summary }) => summary.lifecycle === "Trashed",
    ).length;
    const inTrash = mode === "trash";
    const showTrash = inTrash || trashed > 0;
    if (showTrash !== lifecycle.select.children.length > liveOptions.length) {
      lifecycle.select.replaceChildren(
        ...liveOptions,
        ...(showTrash ? [option("trash", "Trash")] : []),
      );
      lifecycle.select.value = mode;
    }
    const hide = mode === "inbox" && !hasArchive && !showTrash;
    if (
      hide &&
      !lifecycle.caption.hidden &&
      input.isConnected &&
      lifecycle.caption.contains(document.activeElement)
    )
      input.focus();
    lifecycle.caption.hidden = hide;
    const scope = hide ? undefined : scopes.get(mode);
    const total = inTrash ? trashed : displayed.size - trashed;
    const text = `${String(total)} confirmed ${total === 1 ? "article" : "articles"}${inTrash ? " in Trash" : ""}.`;
    if (count.textContent !== text) count.textContent = text;
    return {
      count: filterRows(
        displayed.values(),
        { mode, matches, inFolder: folder.includes },
        input,
      ),
      scope: [scope, folder.scope()].filter(Boolean).join(", ") || undefined,
    };
  };
  return { ...lifecycle, filter, count };
}

/**
 * Own confirmed rows, ordering, lifecycle filtering and the total library count.
 * @param input - Search field to focus when a selected lifecycle hides a control.
 * @returns List controls and callbacks for reconciling the confirmed prefix.
 */
export function articleLibraryRows(input: HTMLInputElement) {
  const status = document.createElement("p");
  status.textContent = "Loading articles…";
  status.setAttribute("role", "status");
  const rows = document.createElement("ol");
  const displayed = new Map<string, LibraryRow>();
  const order = choiceControl("Order articles", [
    ["recorded", "Recorded order"],
    ["recent", "Most recently confirmed first"],
    ["title", "Title A–Z"],
  ]);
  const folder = folderFilter(input);
  const note = document.createElement("small");
  note.className = "article-order-note";
  note.textContent = "Row numbers show recorded order.";
  const lifecycle = lifecycleControl(displayed, input, folder);
  const { count } = lifecycle;
  const reorder = () => {
    orderRows(rows, [...displayed.values()], order.select.value);
  };
  order.select.onchange = reorder;
  const append = (entry: LibraryRow) => {
    rows.append(entry.row);
    displayed.set(entry.summary.id, entry);
  };
  const update = (previous: number) => {
    count.hidden = false;
    if (previous !== displayed.size) reorder();
    status.textContent = displayed.size
      ? ""
      : "No offline articles in this library.";
  };
  return {
    displayed,
    status,
    elements: [
      status,
      order.caption,
      lifecycle.caption,
      folder.caption,
      note,
      count,
      rows,
    ],
    append,
    update,
    filter: lifecycle.filter,
    lifecycle: lifecycle.select,
    folder: folder.select,
    folderAnchor: folder.caption,
    folders: folder.folders,
    updateFolders: folder.update,
  };
}

type SearchControls = {
  form: HTMLFormElement;
  input: HTMLInputElement;
  clear: HTMLButtonElement;
  notice: HTMLElement;
};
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
    return "Invalid search. Enter words or double-quoted phrases.";
  if (phase === "unavailable") return "Offline search is unavailable.";
  if (phase === "idle" && visible.scope === undefined) return "";
  const suffix = visible.scope === undefined ? "" : ` in ${visible.scope}`;
  if (phase === "results" && !visible.count)
    return `No matching offline articles${suffix}.`;
  const kind = phase === "results" ? " matching" : "";
  return `${String(visible.count)}${kind} ${visible.count === 1 ? "article" : "articles"}${suffix}.`;
}

type SearchView = {
  panel: HTMLElement;
  library: ReturnType<typeof articleLibraryRows>;
  controls: SearchControls;
  reconcile: (snapshot: ArticleSnapshot, hideNew: boolean) => void;
  readList: () => Promise<ArticleSnapshot>;
};
type Find = (
  query: string,
  signal: AbortSignal,
) => ReturnType<typeof searchInWorker>;

/** Read and reconcile a fresh unfiltered snapshot under the current view revision.
 * @param view - Selected reader and its authoritative summary reader.
 * @param current - Predicate rejecting superseded async results.
 * @param render - Reapply lifecycle visibility to the reconciled rows.
 */
async function readUnfiltered(
  view: SearchView,
  current: () => boolean,
  render: () => void,
) {
  try {
    const snapshot = await view.readList();
    if (!current()) return;
    view.reconcile(snapshot, false);
    render();
  } catch {
    if (current())
      view.library.status.textContent = "Offline articles are unavailable.";
  }
}

/** Own search and lifecycle selection for a single verified library view.
 * @param view - Scoped reader, list controls and snapshot reconciliation callback.
 * @param find - Read matching IDs and summaries from a selected checkpoint.
 * @returns Read callback and a way to repaint counts without another search.
 */
export function articleSearch(view: SearchView, find: Find) {
  const { panel, library, controls, reconcile } = view;
  const { form, input, clear, notice } = controls;
  let query = "";
  let matches: Set<string> | undefined;
  let phase: SearchPhase = "idle";
  let revision = 0;
  let pending: AbortController | undefined;
  const beginRead = () => {
    const now = ++revision;
    pending?.abort();
    return () => panel.isConnected && now === revision;
  };
  const render = () => {
    notice.textContent = searchNotice(phase, library.filter(matches));
  };
  const search = async () => {
    const current = beginRead();
    if (!query) {
      matches = undefined;
      phase = "idle";
      render();
      return readUnfiltered(view, current, render);
    }
    phase = "searching";
    render();
    pending = new AbortController();
    try {
      const result = await find(query, pending.signal);
      if (!current()) return;
      if (result) reconcile(result, true);
      matches = new Set(result?.matches);
      phase = result ? "results" : "invalid";
      render();
    } catch {
      if (current()) {
        matches = new Set();
        phase = "unavailable";
        render();
      }
    }
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const next = input.value.trim();
    if (next !== query && next) matches = new Set();
    query = next;
    return search();
  };
  clear.onclick = () => {
    input.value = query = "";
    input.focus();
    return search();
  };
  library.lifecycle.onchange = render;
  return { search, render };
}
