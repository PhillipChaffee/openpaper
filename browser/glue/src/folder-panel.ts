import { folder_names_request } from "../../../target/browser-store/openpaper_browser";
import type { articleLibraryRows } from "./article-library";
import {
  guardFor,
  type ArticleSession,
  type LibraryView,
} from "./article-transport";
import type { Binding } from "./confirmed";
import { folderNameForm } from "./folder-name-form";
import {
  assignFolderName,
  readFolderNames,
  refreshFolderNames,
} from "./folder-names";
import { SessionRejected } from "./session";
import type { articleArchive } from "./article-archive";

type Selection = { binding: Binding; archive?: LibraryView | undefined };
type View = {
  panel: HTMLElement;
  library: Pick<
    ReturnType<typeof articleLibraryRows>,
    "folder" | "folderAnchor" | "updateFolders"
  >;
  beforeFilterChange?: (() => void) | undefined;
  repaint: () => void;
  watch?: ReturnType<typeof articleArchive>["watch"] | undefined;
};
type Assignment = { id: string; name: string };

/** Use the actual wire validator before transmitting a proposed name.
 * @param binding - Independently selected account and library.
 * @param assignment - User selection and the proposed display name.
 * @returns Whether this selection can produce a valid assignment.
 */
function valid(binding: Binding, assignment: Assignment) {
  try {
    folder_names_request(
      JSON.stringify(binding),
      JSON.stringify([assignment.id]),
      assignment.name,
    );
    return true;
  } catch {
    return false;
  }
}

type Lookup = {
  binding: Binding;
  session: (ArticleSession & Pick<LibraryView, "recheck">) | undefined;
  active: () => boolean;
  publish: (
    labels: ReadonlyMap<string, string>,
    checked?: readonly string[],
  ) => void;
};

/** Publish local and optional service names only to the latest request.
 * @param db - Selected browser database.
 * @param lookup - Scoped loader and callbacks.
 * @returns A refresh function that leaves article data usable if lookup fails.
 */
function nameLookup(db: IDBDatabase, lookup: Lookup) {
  let revision = 0;
  const { active, binding, session, publish } = lookup;
  return async (ids: readonly string[]) => {
    const version = ++revision;
    if (!ids.length || !active()) return;
    const current = () => version === revision && active();
    try {
      const cached = await readFolderNames(db, binding, ids);
      if (!current()) return;
      publish(cached);
      if (!session) return;
      await refreshFolderNames(db, session, ids);
      if (!current()) return;
      const saved = await readFolderNames(db, binding, ids);
      if (current()) publish(saved, ids);
    } catch (error) {
      if (error instanceof SessionRejected && current())
        await session?.recheck();
    }
  };
}

/** Reuse the signed-in reader transport and its live session guard.
 * @param binding - Independently selected local and remote replica.
 * @param view - Currently selected online reader.
 * @returns A session frozen to that reader's identity.
 */
function online(binding: Binding, view: LibraryView) {
  return {
    binding,
    identity: view.identity,
    check: guardFor(view),
    recheck: view.recheck,
  };
}

/** Disable naming during a conflicting order without blocking folder navigation.
 * @param view - Folder filter and observer for this retained Folio reader.
 * @param binding - Selected folder namespace.
 * @param actions - Current verification and explicit assignment callback.
 * @returns Name form painter for confirmed labels and queue changes.
 */
function installEditor(
  view: View,
  binding: Binding,
  actions: Pick<
    Parameters<typeof folderNameForm>[1],
    "active" | "eligible" | "save"
  >,
) {
  const { library } = view;
  let blocked = !!view.watch;
  const editor = folderNameForm(library.folderAnchor, {
    ...actions,
    filter: library.folder,
    eligible: (id) => !blocked && actions.eligible(id),
    valid: (value) => valid(binding, value),
  });
  view.watch?.(({ order, busy, unavailable }) => {
    blocked = !!order || busy || unavailable;
    editor();
  });
  return editor;
}

/** Keep optional folder metadata independent of article download and search.
 * @param db - Authoritative reader database.
 * @param selection - Confirmed device binding and optional live web session.
 * @param view - Current reader and scoped selectors.
 * @returns Folder reconciliation and explicit refresh controls for one library.
 */
export function folderPanel(db: IDBDatabase, selection: Selection, view: View) {
  const { binding, archive } = selection;
  const { library, panel, repaint } = view;
  const session = archive && online(binding, archive);
  const labels = new Map<string, string>();
  let ids: readonly string[] = [];
  let checked = new Set<string>();
  const active = () => panel.isConnected && (!archive || archive.active());
  const allowed = (id: string) =>
    checked.has(id) && !labels.has(id) && ids.includes(id);
  const eligible = (id: string) => active() && allowed(id);
  const render = () => {
    library.updateFolders(ids, labels);
    editor?.();
  };
  const update = (next: readonly string[]) => {
    ids = next;
    render();
  };
  const lookup = nameLookup(db, {
    binding,
    session,
    active,
    publish: (names, confirmed) => {
      if (confirmed) checked = new Set(confirmed);
      for (const [id, name] of names) labels.set(id, name);
      render();
      repaint();
    },
  });
  const refresh = () => lookup(ids);
  const save = async (assignment: Assignment) => {
    if (!session || !eligible(assignment.id)) throw Error("Folder changed.");
    try {
      await assignFolderName(db, session, assignment);
    } catch (error) {
      if (error instanceof SessionRejected && active()) await archive.recheck();
      else await refresh();
      throw error;
    }
    if (!active()) throw Error("Library selection changed.");
    labels.set(assignment.id, assignment.name);
    render();
    repaint();
  };
  const editor =
    session && installEditor(view, binding, { active, eligible, save });
  library.folder.onchange = () => {
    view.beforeFilterChange?.();
    editor?.();
    repaint();
  };
  return { update, refresh };
}
