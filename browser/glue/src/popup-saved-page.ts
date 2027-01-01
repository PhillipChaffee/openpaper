/// <reference lib="dom" />
import { withSavedLibrary } from "./saved-page-library";
import { savedPageLabel } from "./saved-page-store";

export type LocalReceipt = Parameters<typeof savedPageLabel>[1];
type Row = { receipt: LocalReceipt; entry: HTMLLIElement; id: HTMLSpanElement };
const action = document.querySelector("#read-saved-page") as HTMLAnchorElement;
const details = document.querySelector(
  "#receipt-details",
) as HTMLDetailsElement;
const list = document.querySelector("#receipts") as HTMLUListElement;
let rows: Row[] = [];
let revision = 0;
let captureRevision = 0;
let reading = false;

/** Link only a capture whose exact receipt passed the local store check.
 * @param anchor - Popup action or saved title.
 * @param receipt - Verified local acknowledgement.
 */
function link(anchor: HTMLAnchorElement, receipt: LocalReceipt) {
  anchor.href = "./saved-page.html#" + receipt.capture;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
}

/** Clear navigation before permission or collection, even for connected sends.
 * @returns A local result handler valid only until another capture starts.
 */
export function beginCapture() {
  const current = ++captureRevision;
  action.hidden = true;
  action.removeAttribute("href");
  return async (db: IDBDatabase, receipt: LocalReceipt) => {
    if (current !== captureRevision) return;
    const title = await savedPageLabel(db, receipt);
    if (title && current === captureRevision) {
      link(action, receipt);
      action.hidden = false;
    }
  };
}

/** Serialize title reads across list replacements and rapid disclosure changes. */
async function refreshTitles() {
  const current = ++revision;
  if (reading || !details.open || !rows.length) return;
  reading = true;
  await withSavedLibrary(async (db, active) => {
    const stale = () => !active() || !details.open || current !== revision;
    for (const { receipt, entry, id } of rows) {
      if (stale()) return;
      const title = await savedPageLabel(db, receipt);
      if (stale()) return;
      if (!title) continue;
      const anchor = document.createElement("a");
      anchor.dir = "auto";
      anchor.textContent = title;
      link(anchor, receipt);
      entry.replaceChildren(anchor, id);
    }
  });
  reading = false;
  if (current !== revision) void refreshTitles();
}

details.ontoggle = () => {
  if (!details.open)
    for (const { entry, id } of rows) entry.replaceChildren(id);
  void refreshTitles();
};

/** Render durable IDs synchronously, independently of optional page lookups.
 * @param receipts - Original acknowledgements from replay.
 */
export function renderReceipts(receipts: LocalReceipt[]) {
  const history = document.createDocumentFragment();
  rows = receipts.map((receipt) => {
    const entry = document.createElement("li");
    const id = document.createElement("span");
    id.className = "receipt-id";
    id.textContent = receipt.item + " · " + receipt.destination.Local;
    entry.append(id);
    history.append(entry);
    return { receipt, entry, id };
  });
  list.replaceChildren(history);
  void refreshTitles();
}
