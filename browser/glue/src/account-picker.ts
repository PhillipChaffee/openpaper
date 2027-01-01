/// <reference lib="dom" />
import { selectReplica } from "./web";
import {
  confirmedLibraryItems,
  createReplicaFolder,
  valid_replica,
} from "./account-actions";
import { selectedEditStatus } from "./folio-edit-head";
import { showArticles } from "./articles";
import {
  folderRecovery,
  resetFolders,
  type FolderControls,
} from "./folder-recovery";
import { enableDownload } from "./download-action";
import { stopAutomaticDownloads } from "./automatic-downloads";
import { csrfFor, type SessionIdentity } from "./session";
import { mountFavorites, stopFavorites } from "./favorite-controls";
import {
  mountReadingPositions,
  stopReadingPositions,
} from "./reading-position-controls";
import { confirmedScope, type Binding } from "./confirmed";
import { readRow } from "./storage";
import { retireReceiver } from "./reader-receiver";
import {
  addSavedLibraryOptions,
  mountLibraryDetails,
} from "./saved-library-picker";

export type Controls = {
  sessionCurrent?: (() => boolean) | undefined;
  picker: HTMLSelectElement;
  status: HTMLOutputElement;
  articles: HTMLElement;
  items: HTMLElement;
  create: HTMLButtonElement;
  download: HTMLButtonElement;
  downloadStatus: HTMLOutputElement;
  downloadNotice?: HTMLElement | null;
  folders?: FolderControls | undefined;
  automatic?: HTMLInputElement | null;
  favorites?:
    { checkbox: HTMLInputElement; status: HTMLOutputElement } | undefined;
  positions?:
    { checkbox: HTMLInputElement; status: HTMLOutputElement } | undefined;
  capture?: HTMLDetailsElement | null;
  receiver?: HTMLElement | null;
};
type Choice = Parameters<typeof selectReplica>[1];
type ActiveChoice = Choice &
  (
    | { identity: SessionIdentity; recheck: () => Promise<void> }
    | { identity?: undefined; cachedIdentity?: SessionIdentity }
  );

/**
 * Find stored replica names or a pending operation using IDB keys only.
 * @param store - Authoritative object store.
 * @param range - Key range confined to the requested namespace.
 * @param count - Optional maximum number of keys.
 * @returns Matching key paths.
 */
function keys(
  store: IDBObjectStore,
  range: IDBKeyRange,
  count?: number,
): Promise<IDBValidKey[]> {
  return new Promise((resolve, reject) => {
    const req = store.getAllKeys(range, count);
    req.onsuccess = () => {
      resolve(req.result);
    };
    req.onerror = () => {
      reject(req.error ?? new Error("Account lookup failed"));
    };
  });
}

/**
 * Read the first pending edit for the selected saved account.
 * @param db - Reader database.
 * @param choice - Account and local replica selected by the user.
 * @param passive - A verified external change to the retained Folio queue.
 * @returns Local queue status and whether the binding has all valid identifiers.
 */
async function selectedView(db: IDBDatabase, choice: Choice, passive: boolean) {
  const scope = ["library", choice.local];
  const [first] = await keys(
    db.transaction("rows").objectStore("rows"),
    IDBKeyRange.bound(
      [...scope, "outbox/"],
      [...scope, "outbox0"],
      false,
      true,
    ),
    1,
  );
  const operation =
    Array.isArray(first) && typeof first[2] === "string"
      ? first[2].slice("outbox/".length)
      : "";
  const replica = await selectReplica(db, choice, operation);
  const status = await selectedEditStatus(db, replica, passive);
  const complete = valid_replica(choice.local, JSON.stringify(replica.binding));
  return { replica, status, complete };
}

/**
 * Discover complete replica bindings, independently skipping damaged records.
 * @param db - Reader database.
 * @param allowed - Destination permitted by the verified session.
 * @returns Valid replica choices.
 */
async function discover(db: IDBDatabase, allowed?: Choice["destination"]) {
  const ids = await keys(
    db.transaction("revisions").objectStore("revisions"),
    IDBKeyRange.bound(["library"], ["library", []]),
  );
  const choices = new Map<string, Choice>();
  for (const key of ids) {
    if (!Array.isArray(key) || typeof key[1] !== "string") continue;
    const local = key[1];
    const value = await readRow(db, ["library", local], "binding");
    if (typeof value !== "string" || !valid_replica(local, value)) continue;
    const binding = JSON.parse(value) as {
      remote: Choice["destination"];
    };
    const destination = binding.remote;
    if (
      allowed &&
      (allowed.account !== destination.account ||
        allowed.server !== destination.server ||
        allowed.library !== destination.library)
    )
      continue;
    choices.set(local, { local, destination });
  }
  return choices;
}

/**
 * Queue a local folder and reconcile the view only while it owns the controls.
 * @param db - Authoritative reader database.
 * @param action - Local edit and its view fence.
 * @param action.create - Selected replica's folder button.
 * @param action.status - Visible replica status.
 * @param action.replica - Independently selected authoring replica.
 * @param action.current - Predicate for whether the view is still active.
 * @param action.refresh - Reconcile the selected replica in place.
 */
async function createFolder(
  db: IDBDatabase,
  action: {
    create: HTMLButtonElement;
    status: HTMLOutputElement;
    replica: Awaited<ReturnType<typeof selectedView>>["replica"];
    current: () => boolean;
    refresh: () => Promise<void>;
  },
) {
  action.create.disabled = true;
  try {
    await createReplicaFolder(db, action.replica);
  } catch (error) {
    if (action.current()) action.status.value = String(error);
    return;
  }
  if (action.current()) await action.refresh();
}

/**
 * Cancel handlers and visible status from the previously selected replica.
 * @param controls - Account picker controls that persist through selection changes.
 */
function resetActions(controls: Controls) {
  const { create, download, downloadStatus, status, items } = controls;
  if (controls.capture) controls.capture.hidden = true;
  if (controls.folders) resetFolders(controls.folders);
  if (controls.receiver) retireReceiver(controls.receiver);
  if (controls.automatic) stopAutomaticDownloads(controls.automatic);
  const { favorites, positions } = controls;
  if (favorites) stopFavorites(favorites.checkbox, favorites.status);
  if (positions) stopReadingPositions(positions.checkbox, positions.status);
  status.value = "";
  items.textContent = "";
  create.disabled = download.disabled = true;
  create.onclick = download.onclick = null;
  downloadStatus.value = "";
  if (controls.downloadNotice) controls.downloadNotice.textContent = "";
}

/**
 * Decide if a retained reader must be replaced because the replica identity changed.
 * @param reading - Binding of a reader reused during same-selection authoring.
 * @param binding - Freshly selected storage binding.
 * @returns Whether the reader's independently scoped checkpoint differs.
 */
function scopeChanged(reading: Binding | undefined, binding: Binding) {
  return (
    reading !== undefined &&
    JSON.stringify(confirmedScope(reading)) !==
      JSON.stringify(confirmedScope(binding))
  );
}

/**
 * Clear the previous account before starting any asynchronous lookup.
 * @param controls - Retained picker controls and library region.
 * @param showDetails - Clear complete identifiers from the previous selection.
 */
function resetSelection(controls: Controls, showDetails: () => void) {
  showDetails();
  resetActions(controls);
  controls.articles.replaceChildren();
}

/** Resolve optional sync tools without requiring a grant for local reading.
 * @param active - Independently selected live or cached identity.
 * @returns Public identity and verification state when this device has a grant.
 */
function syncSession(active: ActiveChoice | undefined) {
  const identity = active?.identity ?? active?.cachedIdentity;
  try {
    if (identity && csrfFor(identity))
      return { identity, verified: !!active?.identity };
  } catch {
    // Unreadable grants cannot authorize sync.
  }
  return undefined;
}

/** Mount an account-scoped reader and optional queue controls.
 * @param db - Browser database.
 * @param controls - Visible reader controls for this session.
 * @param selection - Replica and the current picker generation's callbacks.
 * @param selection.active - Independently selected signed-in device, if any.
 * @param selection.binding - Verified browser replica.
 * @param selection.current - Liveness fence across account switches.
 * @param selection.refresh - Re-read the selected replica in place.
 * @returns Local queue refresh for Settings and the retained reader.
 */
function mountReader(
  db: IDBDatabase,
  controls: Controls,
  selection: {
    active: ActiveChoice | undefined;
    binding: Binding;
    current: () => boolean;
    refresh: (passive?: boolean) => Promise<void>;
  },
) {
  const { active, binding, current, refresh } = selection;
  const session = syncSession(active);
  const sync = session && { binding, current, ...session };
  const favorites =
    sync && controls.favorites && mountFavorites(db, controls.favorites, sync);
  const positions =
    sync &&
    controls.positions &&
    mountReadingPositions(db, controls.positions, sync);
  const archive =
    session && active?.identity
      ? enableDownload(db, controls, {
          identity: active.identity,
          binding,
          current,
          reader: () => reader,
          recheck: active.recheck,
          refresh,
          favorites,
          positions,
        })
      : undefined;
  let refreshQueue: (() => Promise<void>) | undefined;
  const reader = showArticles(controls.articles, db, {
    bindDownload: archive?.bindDownload,
    queueChanged: () => refresh(true),
    bindQueue: (check) => {
      refreshQueue = check;
    },
    binding,
    archive,
    current: () => current() && (controls.sessionCurrent?.() ?? true),
    favorites,
    annotations: session,
    positions,
  });
  const { folders } = controls;
  const check = archive && folders && folderRecovery(db, folders, archive);
  return (retained: boolean) => {
    void check?.();
    if (retained) void refreshQueue?.();
  };
}

/**
 * Own the selected replica view across local authoring and remote article reads.
 * @param db - Reader database.
 * @param controls - Account selection, visible contents and local edit controls.
 * @param active - Authenticated destination and its current authoring replica.
 * @returns A callback for selecting a different replica or reconciling the current one.
 */
function selectionRefresher(
  db: IDBDatabase,
  controls: Controls,
  active?: ActiveChoice,
) {
  const { status, items, create } = controls;
  const showDetails = mountLibraryDetails(controls.picker);
  let refreshEdits: ReturnType<typeof mountReader>;
  let generation = 0;
  let latestRead = 0;
  const refresh = async (choice?: Choice, prior?: Binding, passive = false) => {
    const current = prior ? generation : ++generation;
    const revision = ++latestRead;
    if (!prior) resetSelection(controls, showDetails);
    if (!choice) return;
    try {
      const view = await selectedView(db, choice, passive);
      if (revision !== latestRead) return;
      const { binding } = view.replica;
      if (scopeChanged(prior, binding)) {
        await refresh(choice);
        return;
      }
      const selected = !active || active.local === choice.local;
      const update = (external = false) => refresh(choice, binding, external);
      if (!prior)
        refreshEdits = mountReader(db, controls, {
          active: selected ? active : undefined,
          binding,
          current: () => current === generation,
          refresh: update,
        });
      refreshEdits(!!prior);
      items.textContent = confirmedLibraryItems(view.replica).join("\n");
      status.value = view.status;
      showDetails(view.complete ? choice : undefined);
      if (!selected) return;
      create.disabled = false;
      create.onclick = () =>
        createFolder(db, {
          create,
          status,
          replica: view.replica,
          current: () => current === generation,
          refresh: update,
        });
    } catch (error) {
      if (revision !== latestRead) return;
      if (prior) {
        ++generation;
        resetSelection(controls, showDetails);
      }
      status.value = String(error);
    }
  };
  return refresh;
}

/**
 * Discover saved replicas and connect selection changes to their scoped reader.
 * @param db - Reader database.
 * @param controls - Account selection, visible contents and local edit controls.
 * @param active - Authenticated destination and its current authoring replica.
 */
export async function mountAccountPicker(
  db: IDBDatabase,
  controls: Controls,
  active?: ActiveChoice,
) {
  const { picker } = controls;
  const choices = await discover(db, active?.destination);
  addSavedLibraryOptions(picker, choices.values());
  picker.disabled = !choices.size;
  const refresh = selectionRefresher(db, controls, active);
  const refreshSelection = () => refresh(choices.get(picker.value));
  picker.onchange = refreshSelection;
  if (active) {
    picker.value = active.local;
    await refreshSelection();
  }
}
