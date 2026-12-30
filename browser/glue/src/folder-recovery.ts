import { guardFor, type LibraryView } from "./article-transport";
import { deliverFolder } from "./folder-delivery";
import { readPendingFolder, type PendingFolder } from "./folder-outbox";
import { SessionRejected } from "./session";

export type FolderControls = {
  panel: HTMLElement;
  send: HTMLButtonElement;
  status: HTMLElement;
};
type Result = "changed" | "received" | "delayed" | "unconfirmed";
type Feedback = { operation: string; result: Result };

const invalid =
  "Could not verify the queued folder. Keep this browser’s data and reopen the library.";
const changed = "The queue changed.";

/** Reconcile the local selection after a verified write, then pull the feed.
 * @param db - Reader database.
 * @param view - Mounted account and its callbacks.
 * @param operation - The operation selected before the network check.
 * @returns Acknowledgement and refresh state for this specific change.
 */
async function submit(
  db: IDBDatabase,
  view: LibraryView,
  operation: string,
): Promise<Result> {
  let applied;
  try {
    applied = await deliverFolder(db, view, operation);
  } catch (error) {
    if (error instanceof SessionRejected && view.active()) await view.recheck();
    return "unconfirmed";
  }
  if (!view.active()) return "changed";
  await view.refresh();
  if (!applied || !view.active()) return "changed";
  return (await view.download()) ? "received" : "delayed";
}

/** Describe the current verified head, even when the last click was in another tab.
 * @param pending - Verified next change, if one is ready.
 * @param last - Outcome scoped to the action previously clicked here.
 * @returns Text for the live status region.
 */
function message(pending?: PendingFolder, last?: Feedback) {
  if (!pending) {
    if (!last) return "";
    if (last.result === "received") return "Folder saved.";
    if (last.result === "delayed")
      return "Folder saved. Download again to see the latest library.";
    return changed;
  }
  const number = String(pending.sequence);
  if (last?.operation === pending.operation && last.result === "unconfirmed")
    return (
      "No confirmation for folder change " +
      number +
      ". Send it again to retry."
    );
  const prefix =
    last && (last.result === "changed" || last.result === "unconfirmed")
      ? changed + " "
      : "";
  return prefix + "Folder change " + number + " is ready to send.";
}

/** Retire the old button and clear any previously selected account's status.
 * @param controls - Elements reused when the account picker changes.
 */
export function resetFolders(controls: FolderControls) {
  controls.panel.hidden = true;
  controls.send.onclick = null;
  controls.send.disabled = true;
  controls.status.textContent = "";
}

/** Restore keyboard focus only if disabling Send displaced it.
 * @param controls - Buttons and live status owned by the selected library.
 * @returns A callback for the current lookup or explicit send.
 */
function focusAfter(controls: FolderControls) {
  const { send, status, panel } = controls;
  const doc = send.ownerDocument;
  const owned = doc.activeElement === send;
  return () => {
    if (
      owned &&
      !panel.hidden &&
      (doc.activeElement === doc.body || doc.activeElement === send)
    )
      (send.hidden ? status : send).focus();
  };
}

/** Connect one explicit send to one verified queued folder, never a background drain.
 * @param db - Reader store.
 * @param controls - Recovery panel in the current account settings.
 * @param view - Signed-in selection that owns this panel.
 * @returns A read-only queue refresh for local edits and acknowledgements.
 */
export function folderRecovery(
  db: IDBDatabase,
  controls: FolderControls,
  view: LibraryView,
) {
  const { panel, send, status } = controls;
  const active = () => panel.isConnected && view.active();
  let version = 0;
  let busy = false;
  const refresh = async (last?: Feedback, focus = focusAfter(controls)) => {
    if (!active() || busy) return;
    const revision = ++version;
    send.disabled = true;
    send.onclick = null;
    let pending;
    try {
      pending = await readPendingFolder(db, view.binding, guardFor(view));
    } catch {
      if (revision !== version || !active()) return;
      panel.hidden = false;
      send.hidden = true;
      status.textContent = invalid;
      focus();
      return;
    }
    if (revision !== version || !active()) return;
    status.textContent = message(pending, last);
    panel.hidden = !status.textContent;
    send.hidden = !pending;
    if (!pending) {
      focus();
      return;
    }
    const operation = pending.operation;
    send.disabled = false;
    const click = async () => {
      if (!active() || send.disabled || send.onclick !== click) return;
      const restore = focusAfter(controls);
      busy = true;
      send.disabled = true;
      status.textContent = "Sending folder change…";
      const result = await submit(db, view, operation).catch(
        () => "unconfirmed" as const,
      );
      busy = false;
      await refresh({ operation, result }, restore);
    };
    send.onclick = click;
    focus();
  };
  return refresh;
}
