/// <reference lib="dom" />
import { decode_frame_json } from "../../../target/browser-store/openpaper_browser";
import type { Wire } from "./generated/wire";
import { withSavedLibrary } from "./saved-page-library";
import { appendPassageAction } from "./popup-passage";
import { savedPageSummary, savedPageLabel } from "./saved-page-store";

type LocalReceipt = Parameters<typeof savedPageLabel>[1];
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
 * @returns A local result handler that tries matching candidates until one verifies or another capture starts.
 */
export function beginCapture() {
  const current = ++captureRevision;
  action.hidden = true;
  action.removeAttribute("href");
  return async (db: IDBDatabase, candidates: LocalReceipt[]) => {
    for (const receipt of candidates) {
      if (current !== captureRevision) return;
      const title = await savedPageLabel(db, receipt);
      if (current !== captureRevision) return;
      if (title) {
        link(action, receipt);
        action.hidden = false;
        return;
      }
    }
  };
}

/** Serialize receipt summary reads across list replacements and rapid disclosure changes. */
async function refreshSummaries() {
  const current = ++revision;
  if (reading || !details.open || !rows.length) return;
  reading = true;
  await withSavedLibrary(async (db, active) => {
    const visible = () =>
      !globalThis.closed &&
      document.visibilityState !== "hidden" &&
      details.open &&
      current === revision;
    const stale = () => !active() || !visible();
    for (const { receipt, entry, id } of rows) {
      if (stale()) return;
      const summary = await savedPageSummary(db, receipt);
      if (stale()) return;
      if (!summary) continue;
      const anchor = document.createElement("a");
      anchor.dir = "auto";
      anchor.textContent = summary.label;
      link(anchor, receipt);
      entry.replaceChildren(anchor, id);
      if (summary.hasPassage)
        appendPassageAction(
          entry,
          receipt,
          () => entry.isConnected && visible(),
        );
    }
  });
  reading = false;
  if (current !== revision) void refreshSummaries();
}

details.ontoggle = () => {
  if (!details.open)
    for (const { entry, id } of rows) entry.replaceChildren(id);
  void refreshSummaries();
};

/** Decode one stored acknowledgement without letting damaged UTF-8 or JSON block history.
 * @param bytes - Original acknowledgement returned by replay.
 * @returns Supported local or desktop receipt, or undefined if damaged.
 */
function decodeReceipt(bytes: Uint8Array) {
  try {
    const json = decode_frame_json(bytes);
    if (json === undefined) return undefined;
    const { payload } = JSON.parse(json) as Wire["WireMessage"];
    if ("Receipt" in payload && "Local" in payload.Receipt.destination)
      return { ...payload.Receipt, destination: payload.Receipt.destination };
    return undefined;
  } catch {
    return undefined;
  }
}

/** Render readable durable IDs and a warning independently of optional page lookups.
 * @param frames - Original acknowledgements from replay.
 * @returns Receipts with supported acknowledgement fields and canonical IDs.
 */
export function renderReceipts(frames: Uint8Array[]) {
  const receipts = frames
    .map(decodeReceipt)
    .filter((receipt) => receipt !== undefined);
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
  if (receipts.length !== frames.length) {
    const warning = document.createElement("li");
    warning.textContent = "Some saved receipts could not be read.";
    history.append(warning);
  }
  list.replaceChildren(history);
  void refreshSummaries();
  return receipts;
}
