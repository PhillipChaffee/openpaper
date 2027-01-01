import type { articleLibraryRows } from "./article-library";
import { folderPanel } from "./folder-panel";
import type { articleArchive } from "./article-archive";
import type { ArticleSnapshot } from "./resources";
import { confirmedScope, type Binding } from "./confirmed";
import type { LibraryView } from "./article-transport";
import { readTagNames, refreshTagNames } from "./tag-names";
import { SessionRejected } from "./session";

export type ManualTagLookup = {
  signal: AbortSignal;
  current: () => boolean;
  allowOffline: boolean;
};
export type TagLookup = "lookup" | "refresh" | ManualTagLookup;
type Selection = {
  binding: Binding;
  archive?: LibraryView | undefined;
  current?: (() => boolean) | undefined;
};

/** Check whether this lookup can obtain missing labels after reading the cache.
 * @param mode - Policy and click-scoped LAN permission for this read.
 * @returns Whether server lookup is permitted under the current connectivity hint.
 */
function canLookup(mode: TagLookup | "cache") {
  return (
    mode !== "cache" &&
    (navigator.onLine || (typeof mode === "object" && mode.allowOffline))
  );
}

/** Fetch missing labels under the current session and connectivity fence.
 * @param db - Selected library store.
 * @param binding - Pinned replica.
 * @param archive - Authenticated reader for this replica, if signed in.
 * @returns Whether to reread the cache, including after partial success.
 */
function tagLookup(db: IDBDatabase, binding: Binding, archive?: LibraryView) {
  return async (
    missing: string[],
    mode: TagLookup | "cache",
    current: () => boolean,
  ) => {
    const manual = typeof mode === "object" ? mode.signal : undefined;
    if (!archive || !missing.length || !canLookup(mode)) return false;
    const check = () => {
      if (!current() || !canLookup(mode)) throw Error("Tag lookup retired.");
    };
    try {
      await refreshTagNames(
        db,
        {
          binding,
          identity: archive.identity,
          check,
          ...(manual && { signal: manual }),
        },
        missing,
      );
    } catch (error) {
      if (error instanceof SessionRejected && current())
        await archive.recheck();
    }
    return true;
  };
}

/** Read labels from the chosen replica before looking up missing names in its live session.
 * @param db - Authoritative local reader store.
 * @param selection - Mounted account, replica and optional authenticated transport.
 * @param view - Retained panel and label painter for this library.
 * @param view.panel - Root whose removal retires pending publications.
 * @param view.publish - Paint verified names without changing the selected tag.
 * @returns Lookup triggered by a new set of IDs or a library refresh.
 */
function folioTagNames(
  db: IDBDatabase,
  selection: Selection,
  view: {
    panel: HTMLElement;
    publish: (names: ReadonlyMap<string, string>) => void;
  },
) {
  const { archive } = selection;
  const binding = structuredClone(selection.binding);
  const lookup = tagLookup(db, binding, archive);
  const scope = JSON.stringify(confirmedScope(binding));
  let previous: string | undefined;
  let version = 0;
  let pendingCanLookup: (() => boolean) | undefined;
  const active = () =>
    view.panel.isConnected &&
    (selection.current?.() ?? true) &&
    scope === JSON.stringify(confirmedScope(selection.binding)) &&
    (!archive ||
      (archive.active() &&
        scope === JSON.stringify(confirmedScope(archive.binding))));
  return async (ids: readonly string[], mode: TagLookup | "cache") => {
    const key = JSON.stringify(ids);
    if (
      key === previous &&
      (mode === "lookup" ||
        (mode === "refresh" && pendingCanLookup) ||
        (typeof mode === "object" && pendingCanLookup?.()))
    )
      return;
    previous = key;
    const revision = ++version;
    const manual = typeof mode === "object" ? mode : undefined;
    const current = () =>
      revision === version &&
      active() &&
      (!manual || (!manual.signal.aborted && manual.current()));
    pendingCanLookup = undefined;
    if (!ids.length || !current()) return;
    pendingCanLookup = () => current() && canLookup(mode);
    try {
      const local = await readTagNames(db, binding, ids);
      if (!current()) return;
      view.publish(local);
      const missing = ids.filter((id) => !local.has(id));
      if (!(await lookup(missing, mode, current))) return;
      // Each verified batch commits independently, even if a later request fails.
      if (!current()) return;
      pendingCanLookup = () => false;
      const saved = await readTagNames(db, binding, ids);
      if (current()) view.publish(saved);
    } catch {
      // Leave the last displayed labels intact if storage or the recheck fails.
    } finally {
      if (revision === version) pendingCanLookup = undefined;
    }
  };
}

/** Coordinate optional folder and tag labels for the current verified view.
 * @param db - Local database used by both private label caches.
 * @param selection - Selected replica and optional live editor.
 * @param view - Library controls and their repaint callbacks.
 * @param view.panel - Mounted root for this reader.
 * @param view.library - Stable controls for the selected checkpoint.
 * @param view.render - Repaint counts, selection and visible stories.
 * @param view.beforeFilterChange - Retire any group operation draft.
 * @param view.tags - Installed article and list tag painters.
 * @param view.archive - Optional editor with a pending operation to refresh.
 * @returns Snapshot reconciliation and explicit folder refresh callbacks.
 */
export function libraryPanels(
  db: IDBDatabase,
  selection: Selection,
  view: {
    panel: HTMLElement;
    library: ReturnType<typeof articleLibraryRows>;
    render: () => void;
    beforeFilterChange?: (() => void) | undefined;
    archive?: ReturnType<typeof articleArchive> | undefined;
    tags?: { paint: () => void } | undefined;
  },
) {
  const { panel, library, render } = view;
  const folders = folderPanel(db, selection, {
    ...view,
    watch: library.tags && view.archive?.watch,
    repaint() {
      render();
      void view.archive?.refresh();
    },
  });
  const { tags } = library;
  const lookup =
    tags &&
    folioTagNames(db, selection, {
      panel,
      publish(names) {
        if (tags.setNames(names)) {
          render();
          view.tags?.paint();
        }
      },
    });
  if (tags)
    tags.select.onchange = () => {
      view.beforeFilterChange?.();
      render();
    };
  return {
    refresh: folders.refresh,
    reloadTags: async () => lookup?.(tags?.ids ?? [], "cache"),
    update(snapshot: ArticleSnapshot, mode: TagLookup) {
      folders.update(snapshot.folders);
      const update = lookup?.(snapshot.organization?.tags ?? [], mode);
      return typeof mode === "object" ? update : undefined;
    },
  };
}
