/// <reference lib="dom" />
import { selectReplica } from "./web";
import {
  confirmedLibraryItems,
  createReplicaFolder,
  valid_replica,
} from "./account-actions";
import { showArticles } from "./articles";
import { confirmedScope, type Binding } from "./confirmed";
import { readRow } from "./storage";

export type Controls = {
  picker: HTMLSelectElement;
  status: HTMLOutputElement;
  articles: HTMLElement;
  items: HTMLElement;
  create: HTMLButtonElement;
};
type Choice = Parameters<typeof selectReplica>[1];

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
 * Show confirmed contents and queue new edits under the selected local replica.
 * @param db - Reader database.
 * @param controls - Account selection, visible contents and local edit controls.
 * @param active - Authenticated destination and its current authoring replica.
 */
export async function mountAccountPicker(
  db: IDBDatabase,
  controls: Controls,
  active?: Choice,
) {
  const { picker, status, items, articles, create } = controls;
  const choices = await discover(db, picker, active?.destination);
  picker.disabled = !choices.size;
  let generation = 0;
  const refresh = async (choice: Choice | undefined, reading?: Binding) => {
    const current = ++generation;
    status.value = "";
    items.textContent = "";
    if (!reading) articles.replaceChildren();
    create.disabled = true;
    create.onclick = null;
    if (!choice) return;
    try {
      const view = await selectedView(db, choice);
      if (current !== generation) return;
      const { binding } = view.replica;
      if (
        !reading ||
        JSON.stringify(confirmedScope(reading)) !==
          JSON.stringify(confirmedScope(binding))
      )
        void showArticles(articles, db, binding);
      items.textContent = confirmedLibraryItems(view.replica).join("\n");
      status.value = view.status;
      if (active && active.local !== choice.local) return;
      create.disabled = false;
      create.onclick = async () => {
        create.disabled = true;
        try {
          await createReplicaFolder(db, view.replica);
        } catch (error) {
          if (current === generation) status.value = String(error);
          return;
        }
        if (current === generation) await refresh(choice, binding);
      };
    } catch (error) {
      if (current === generation) {
        if (reading) articles.replaceChildren();
        status.value = String(error);
      }
    }
  };
  const refreshSelection = () => refresh(choices.get(picker.value));
  picker.onchange = refreshSelection;
  if (active) {
    picker.value = active.local;
    await refreshSelection();
  }
}
