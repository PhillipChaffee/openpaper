/// <reference lib="dom" />
import { selectReplica } from "./web";
import {
  confirmedLibraryItems,
  createReplicaFolder,
  valid_replica,
} from "./account-actions";
import { showArticles } from "./articles";
import {
  folderRecovery,
  resetFolders,
  type FolderControls,
} from "./folder-recovery";
import { downloadAction } from "./download-action";
import {
  mountAutomaticDownloads,
  stopAutomaticDownloads,
} from "./automatic-downloads";
import { csrfFor, type SessionIdentity } from "./session";
import { confirmedScope, type Binding } from "./confirmed";
import { readRow } from "./storage";
import { mountCaptureForm } from "./capture-form";
import { mountReceiver, retireReceiver } from "./reader-receiver";

export type Controls = {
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
  capture?: HTMLDetailsElement | null;
  receiver?: HTMLElement | null;
};
type Choice = Parameters<typeof selectReplica>[1];
type ActiveChoice = Choice &
  (
    | { identity: SessionIdentity; recheck: () => Promise<void> }
    | { identity?: undefined }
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
 * @returns Local queue status.
 */
async function selectedView(db: IDBDatabase, choice: Choice) {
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
  const status = replica.pending
    ? `Pending edit ${operation} for ${replica.binding.remote.account}.`
    : `No pending edits for ${replica.binding.remote.account}.`;
  return { replica, status };
}

/**
 * Discover complete replica bindings, independently skipping damaged records.
 * @param db - Reader database.
 * @param picker - Saved account selector.
 * @param allowed - Destination permitted by the verified session.
 * @returns Valid replica choices.
 */
async function discover(
  db: IDBDatabase,
  picker: HTMLSelectElement,
  allowed?: Choice["destination"],
) {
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
    picker.add(
      new Option(
        [
          destination.account,
          destination.server,
          destination.library,
          local,
        ].join(" / "),
        local,
      ),
    );
  }
  return choices;
}

/**
 * Connect an explicit download to the independently selected device and visible view.
 * @param db - Authoritative reader database.
 * @param controls - Download button and status display.
 * @param selection - Verified device, binding, and the view-owned liveness fence.
 * @param selection.identity - Session identity available for revalidation.
 * @param selection.binding - Current selected browser replica.
 * @param selection.current - Whether the selected view still owns its controls.
 * @param selection.reader - Access to this selection’s in-place reader refresh callback.
 * @param selection.refresh - Reconcile local authoring and outbox status.
 * @param selection.recheck - Session reconciliation after an explicit server rejection.
 * @returns Article update callbacks only for a verified device.
 */
function enableDownload(
  db: IDBDatabase,
  controls: Controls,
  selection: {
    identity: SessionIdentity;
    binding: Binding;
    current: () => boolean;
    reader: () => ReturnType<typeof showArticles>;
    refresh: () => Promise<void>;
    recheck: () => Promise<void>;
  },
) {
  const { download } = controls;
  const { identity, current, recheck } = selection;
  const csrf = csrfFor(identity);
  if (!csrf) return;
  const active = () =>
    current() && download.isConnected && csrfFor(identity) === csrf;
  const view = { identity, current: active, recheck, download };
  if (controls.capture) void mountCaptureForm(db, controls.capture, view);
  if (controls.receiver) mountReceiver(controls.receiver, view);
  download.disabled = false;
  const run = downloadAction(db, controls, { ...selection, active });
  download.onclick = () => run();
  if (controls.automatic)
    mountAutomaticDownloads(controls.automatic, {
      identity,
      current: active,
      run,
    });
  return {
    identity,
    binding: selection.binding,
    active,
    recheck,
    refresh: selection.refresh,
    download: run,
  };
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
 */
function resetSelection(controls: Controls) {
  resetActions(controls);
  controls.articles.replaceChildren();
}

/** Mount an account-scoped reader and optional queue controls.
 * @param db - Browser database.
 * @param controls - Visible reader controls for this session.
 * @param selection - Replica and the current picker generation's callbacks.
 * @param selection.active - Independently selected signed-in device, if any.
 * @param selection.binding - Verified browser replica.
 * @param selection.current - Liveness fence across account switches.
 * @param selection.refresh - Re-read the selected replica in place.
 * @returns A local refresh for queued folders, when supported by this reader.
 */
function mountReader(
  db: IDBDatabase,
  controls: Controls,
  selection: {
    active: ActiveChoice | undefined;
    binding: Binding;
    current: () => boolean;
    refresh: () => Promise<void>;
  },
) {
  const { active, binding, current, refresh } = selection;
  const archive = active?.identity
    ? enableDownload(db, controls, {
        identity: active.identity,
        binding,
        current,
        reader: () => reader,
        recheck: active.recheck,
        refresh,
      })
    : undefined;
  const reader = showArticles(controls.articles, db, { binding, archive });
  if (archive && controls.folders)
    return folderRecovery(db, controls.folders, archive);
  return undefined;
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
  let folders: ReturnType<typeof mountReader>;
  let generation = 0;
  let latestRead = 0;
  const refresh = async (choice: Choice | undefined, reading?: Binding) => {
    const current = reading ? generation : ++generation;
    const revision = ++latestRead;
    if (!reading) resetSelection(controls);
    if (!choice) return;
    try {
      const view = await selectedView(db, choice);
      if (revision !== latestRead) return;
      const { binding } = view.replica;
      if (scopeChanged(reading, binding)) {
        await refresh(choice);
        return;
      }
      const selected = !active || active.local === choice.local;
      const update = () => refresh(choice, binding);
      if (!reading)
        folders = mountReader(db, controls, {
          active: selected ? active : undefined,
          binding,
          current: () => current === generation,
          refresh: update,
        });
      void folders?.();
      items.textContent = confirmedLibraryItems(view.replica).join("\n");
      status.value = view.status;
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
      if (reading) {
        ++generation;
        resetSelection(controls);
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
  const choices = await discover(db, picker, active?.destination);
  picker.disabled = !choices.size;
  const refresh = selectionRefresher(db, controls, active);
  const refreshSelection = () => refresh(choices.get(picker.value));
  picker.onchange = refreshSelection;
  if (active) {
    picker.value = active.local;
    await refreshSelection();
  }
}
