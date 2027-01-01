import type { folioControls } from "./folio-controls";
import { folioOrganization } from "./folio-organization";
import type { ArticleSummary, ArticleSnapshot } from "./resources";
import { orderRows, type LibraryRow } from "./article-order";
import { folderFilter, option } from "./folder-filter";

export type { LibraryRow } from "./article-order";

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

/** Offer the same order modes to compact and installed readers.
 * @param folio - Use the short label and toolbar styling of the installed reader.
 * @returns Labeled select with the latest saves first in the installed library.
 */
function orderControl(folio: boolean) {
  const order = choiceControl("Order articles", [
    ["recorded", folio ? "Oldest first" : "Recorded order"],
    ["recent", folio ? "Newest first" : "Most recently confirmed first"],
    ["title", "Title A–Z"],
  ]);
  if (folio) {
    order.caption.className += " folio-order";
    order.select.append(option("manual", "Manual"));
    order.select.value = "recent";
  }
  return order;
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
 * @param criteria.folio - Optional shelf and device-local reading filters.
 * @param criteria.matches - Search result IDs when a query is active.
 * @param criteria.tags - Optional confirmed tag filter.
 * @param criteria.inFolder - Whether the article belongs in the selected folder.
 * @param input - Search field for fallback focus.
 * @returns Count of currently visible rows.
 */
function filterRows(
  entries: Iterable<LibraryRow>,
  criteria: {
    mode: string;
    folio: ReturnType<typeof folioControls> | undefined;
    matches: Set<string> | undefined;
    tags: ReturnType<typeof folioOrganization> | undefined;
    inFolder: (folder: string | null) => boolean;
  },
  input: HTMLElement,
) {
  let count = 0;
  for (const { row, summary, preferences } of entries) {
    const hide =
      !(criteria.mode === "all"
        ? summary.lifecycle !== "Trashed"
        : sections.get(criteria.mode) === summary.lifecycle) ||
      (criteria.folio !== undefined && !criteria.folio.includes(preferences)) ||
      !criteria.inFolder(summary.folder) ||
      criteria.tags?.includes(summary.id) === false ||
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

/** Maintain native lifecycle options in the compact proof reader.
 * @param lifecycle - Native picker with its original live options.
 * @param input - Fallback focus when the picker disappears.
 * @returns Painter for the selected collection.
 */
function legacyLifecycle(
  lifecycle: ReturnType<typeof choiceControl>,
  input: HTMLInputElement,
) {
  const liveOptions = Array.from(lifecycle.select.children);
  return (mode: string, entries: LibraryRow[], trashed: number) => {
    const hasArchive = entries.some(
      ({ summary }) => summary.lifecycle === "Archived",
    );

    const showTrash = mode === "trash" || trashed > 0;
    const offersTrash = lifecycle.select.children.length > liveOptions.length;
    if (showTrash !== offersTrash) {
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

    return hide ? undefined : scopes.get(mode);
  };
}

/** Own the lifecycle selector and apply it to the current confirmed rows.
 * @param displayed - Stable rows and their latest verified metadata.
 * @param input - Visible fallback if the selector or a row becomes hidden.
 * @param controls - Folder and shelf controls for this reader.
 * @param controls.tags - Optional confirmed tag filter.
 * @param controls.folder - The independent folder selector.
 * @param controls.folio - Optional installed-reader navigation.
 * @returns Collection selector and combined visibility callback.
 */
function lifecycleControl(
  displayed: Map<string, LibraryRow>,
  input: HTMLInputElement,
  controls: {
    tags: ReturnType<typeof folioOrganization> | undefined;
    folder: ReturnType<typeof folderFilter>;
    folio?: ReturnType<typeof folioControls> | undefined;
  },
) {
  const { folder, folio, tags } = controls;
  const lifecycle = choiceControl("Show articles", [
    ["inbox", "Inbox"],
    ["archive", "Archive"],
    ["all", "All"],
  ]);
  lifecycle.select.id = "article-lifecycle-filter";
  lifecycle.caption.hidden = true;
  const count = document.createElement("p");
  count.setAttribute("role", "status");
  count.hidden = true;
  const legacyScope = legacyLifecycle(lifecycle, input);
  const filter = (matches?: Set<string>) => {
    const mode = folio?.mode ?? lifecycle.select.value;
    const noFolders = folio?.browsingFolders() && !folder.folders().length;
    const entries = [...displayed.values()];
    const trashed = entries.filter(
      ({ summary }) => summary.lifecycle === "Trashed",
    ).length;
    const inTrash = mode === "trash";
    const scope = legacyScope(mode, entries, trashed);
    lifecycle.select.value = mode;
    const total = inTrash ? trashed : displayed.size - trashed;
    const text = `${String(total)} confirmed ${total === 1 ? "article" : "articles"}${inTrash ? " in Trash" : ""}.`;
    if (count.textContent !== text) count.textContent = text;
    return {
      noFolders,
      count: filterRows(
        displayed.values(),
        {
          mode,
          folio,
          matches,
          tags,
          inFolder: noFolders ? () => false : folder.includes,
        },
        folio && !input.getClientRects().length ? folio.group : input,
      ),
      scope:
        [scope, folder.scope(), tags?.scope(), folio?.scope]
          .filter(Boolean)
          .join(", ") || undefined,
    };
  };
  const sync = () => {
    folio?.setLifecycle(lifecycle.select.value);
  };
  return { ...lifecycle, filter, count, sync };
}

/** Reorder stable rows and give the first visible article lead typography.
 * @param rows - List retaining original row identities.
 * @param displayed - All currently confirmed rows in recorded order.
 * @param sort - Selected order and the full verified manual sequence.
 * @param sort.select - Native sort control.
 * @param sort.tags - Organization attached to this reader.
 * @returns Repaint functions after ordering or filtering.
 */
function rowOrdering(
  rows: HTMLElement,
  displayed: Map<string, LibraryRow>,
  sort: {
    select: HTMLSelectElement;
    tags: ReturnType<typeof folioOrganization> | undefined;
  },
) {
  const { select, tags } = sort;
  const markLead = () => {
    if (!rows.className) return;
    let lead = true;
    for (const entry of Array.from(rows.children)) {
      const visible = !(entry as HTMLElement).hidden;
      entry.classList.toggle("folio-lead", visible && lead);
      if (visible) lead = false;
    }
  };
  const reorder = () => {
    const manual = select.value === "manual" && tags?.order;
    const entries = manual
      ? manual.flatMap((id) => displayed.get(id) ?? [])
      : [...displayed.values()];
    orderRows(rows, entries, select.value);
    markLead();
  };
  select.onchange = reorder;
  return { reorder, markLead };
}

/** Keep read failures visible across repaints until a confirmed snapshot arrives.
 * @returns Library status region and its read and filter transitions.
 */
function libraryStatus() {
  const status = document.createElement("p");
  status.textContent = "Loading articles…";
  status.setAttribute("role", "status");
  let empty: string | undefined;
  return {
    status,
    unavailable: () => {
      empty = undefined;
      status.textContent = "Offline articles are unavailable.";
    },
    loaded: (size: number) => {
      empty = size ? "" : "No offline articles in this library.";
    },
    showEmpty: (noFolders: boolean | undefined) => {
      if (empty !== undefined)
        status.textContent = noFolders ? "No folders yet." : empty;
    },
  };
}

/** Explain how ordinals relate to sorting.
 * @returns Recorded order hint for the compact reader.
 */
function orderNote() {
  const note = document.createElement("small");
  note.className = "article-order-note";
  note.textContent = "Row numbers show recorded order.";
  return note;
}

/** Retain stable rows and order them using the selected library presentation.
 * @param folio - Mount the installed controls for manual order and tag filtering.
 * @returns Row identities, their original ordinals, and the sort controls.
 */
function orderedLibrary(folio: boolean) {
  const rows = document.createElement("ol");
  if (folio) rows.className = "folio-stories";
  const displayed = new Map<string, LibraryRow>();
  const order = orderControl(folio);
  const tags = folio ? folioOrganization(order) : undefined;
  const { reorder, markLead } = rowOrdering(rows, displayed, {
    select: order.select,
    tags,
  });
  const append = (entry: LibraryRow) => {
    rows.append(entry.row);
    displayed.set(entry.summary.id, entry);
  };
  return { rows, displayed, order, tags, append, reorder, markLead };
}

/**
 * Own confirmed rows, ordering, lifecycle filtering and the total library count.
 * @param input - Search field to focus when a selected lifecycle hides a control.
 * @param folio - Optional installed-reader shelf and progress filters.
 * @returns List controls and callbacks for reconciling the confirmed prefix.
 */
export function articleLibraryRows(
  input: HTMLInputElement,
  folio?: ReturnType<typeof folioControls>,
) {
  const { status, unavailable, loaded, showEmpty } = libraryStatus();
  const { rows, displayed, order, tags, append, reorder, markLead } =
    orderedLibrary(!!folio);
  const folder = folderFilter(input, folio?.browsingFolders);
  const lifecycle = lifecycleControl(displayed, input, { folder, folio, tags });
  const { count } = lifecycle;
  const menus = tags?.tools ?? order.caption;
  const place = folio?.placeList({ status, rows, lifecycle, folder, menus });
  if (folio) {
    count.className = "folio-count";
    status.className = "folio-empty";
  }
  const update = (previous: number, snapshot: ArticleSnapshot) => {
    count.hidden = false;
    const changed = tags?.update(snapshot);
    if (
      previous !== displayed.size ||
      (changed && order.select.value === "manual")
    )
      reorder();
    loaded(displayed.size);
  };
  return {
    displayed,
    rows,
    order: order.select,
    tags,
    orderAnchor: menus,
    unavailable,
    elements: [
      status,
      ...(tags ? [] : [order.caption]),
      lifecycle.caption,
      folder.caption,
      orderNote(),
      count,
      rows,
    ],
    append,
    update,
    filter: (matches?: Set<string>) => {
      if (!count.hidden) folio?.paintTotals(displayed.values());
      const result = lifecycle.filter(matches);
      place?.();
      showEmpty(result.noFolders);
      markLead();
      return result;
    },
    syncLifecycle: lifecycle.sync,
    lifecycle: lifecycle.select,
    folder: folder.select,
    folderAnchor: folder.caption,
    folders: folder.folders,
    updateFolders: folder.update,
  };
}
