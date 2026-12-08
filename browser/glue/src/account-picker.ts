/// <reference lib="dom" />
import { selectReplica } from "./web";
import { readRow } from "./storage";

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
async function pendingStatus(db: IDBDatabase, choice: Choice) {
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
  return replica.pending
    ? `Pending edit ${operation} for ${replica.binding.remote.account}.`
    : `No pending edits for ${replica.binding.remote.account}.`;
}

/**
 * Populate the local account switcher from previously bound replicas.
 * @param db - Reader's authoritative local database.
 * @param controls - Local account picker and its live status.
 * @param controls.picker - Select element for a local replica.
 * @param controls.status - Displays only the currently selected replica.
 */
export async function mountAccountPicker(
  db: IDBDatabase,
  controls: { picker: HTMLSelectElement; status: HTMLOutputElement },
) {
  const { picker, status } = controls;
  const ids = await keys(
    db.transaction("revisions").objectStore("revisions"),
    IDBKeyRange.bound(["library"], ["library", []]),
  );
  const choices = new Map<string, Choice>();
  for (const key of ids) {
    if (!Array.isArray(key) || typeof key[1] !== "string") continue;
    const local = key[1];
    const value = await readRow(db, ["library", local], "binding");
    if (typeof value !== "string") continue;
    const binding = JSON.parse(value) as {
      remote: Choice["destination"];
    } | null;
    if (!binding) continue;
    const destination = binding.remote;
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
  picker.disabled = !choices.size;
  let generation = 0;
  picker.onchange = async () => {
    const current = ++generation;
    status.value = "";
    const choice = choices.get(picker.value);
    if (!choice) return;
    try {
      const message = await pendingStatus(db, choice);
      if (current === generation) status.value = message;
    } catch (error) {
      if (current === generation) status.value = String(error);
    }
  };
}
