/// <reference lib="dom" />
import { api, openLibrary, replay } from "./client";
import { readActivePage, readerHelp } from "./extension-page";
import type { PageSnapshot } from "./extension-page";
import {
  nativePermission,
  requestCaptureConsent,
  requireNormalTab,
  usesFirefoxConsent,
} from "./capture-consent";
import { mountReaderPopup } from "./reader-popup";
import { readRow } from "./storage";
import { stagePage, type Draft } from "./extension-capture";
import type { Wire } from "./generated/wire";

type Page = { url: string } | PageSnapshot;
type LocalReceipt = Omit<Wire["CaptureReceiptV1"], "destination"> & {
  destination: Draft["destination"];
};

const output = document.querySelector("output") as HTMLOutputElement;
const buttons =
  document.querySelectorAll<HTMLButtonElement>("#page, form button");
const retry = document.querySelector("#retry") as HTMLButtonElement;
const picker = document.querySelector("#attachment") as HTMLInputElement & {
  files: FileList;
};
const desktopInput = document.querySelector("#desktop") as HTMLInputElement;
const urlInput = document.querySelector("input[type=url]") as HTMLInputElement;
const options = document.querySelector("#save-options") as HTMLDetailsElement;
const result = document.querySelector("#capture-result") as HTMLElement;
const quick = document.querySelector("#quick-result") as HTMLElement;
const manual = document.querySelector("#manual-result") as HTMLElement;
let staged: string | undefined;
let desktopDestination: string | undefined;
let needsNativeGrant = false;
// The loopback proof also loads the popup without extension privileges.
const exposedApi = api as Partial<typeof api> | undefined;
exposedApi?.permissions?.onRemoved?.addListener(({ permissions }) => {
  if (permissions?.includes("nativeMessaging")) needsNativeGrant = true;
});

/** Disable all capture paths together while a frozen draft is pending.
 * @param enabled - Whether the next capture can be collected.
 */
function enableSave(enabled: boolean) {
  buttons.forEach((button) => {
    button.disabled = !enabled;
  });
}

/** Close each connection even when its replay or staging fails.
 * @param action - Work that owns the opened library until it settles.
 * @returns Result of the operation.
 */
async function withLibrary<T>(
  action: (db: IDBDatabase, library: string) => Promise<T>,
) {
  const { db, library } = await openLibrary();
  try {
    return await action(db, library);
  } finally {
    db.close();
  }
}

/** Detect the browser quota failure even when received across an API boundary.
 * @param error - Rejection supplied by IndexedDB or capture replay.
 * @returns Whether storage is full.
 */
function quotaBlocked(error: unknown) {
  return (
    (error as { name?: string } | null | undefined)?.name ===
    "QuotaExceededError"
  );
}

/** Replace the history with durable acknowledgements recovered from the outbox.
 * @param receipts - Confirmed local destinations and item identities.
 */
function renderReceipts(receipts: LocalReceipt[]) {
  const history = document.createDocumentFragment();
  for (const receipt of receipts) {
    const entry = document.createElement("li");
    entry.textContent = receipt.item + " · " + receipt.destination.Local;
    history.append(entry);
  }
  (document.querySelector("#receipts") as HTMLUListElement).replaceChildren(
    history,
  );
}

/** Find unresolved desktop captures and retain the active destination for retry.
 * @param db - Open extension storage.
 * @param failedIds - Captures whose replay failed.
 * @param requested - Capture the current save or retry was waiting for.
 * @returns Pending desktop captures with their frozen destination.
 */
async function recoverDesktop(
  db: IDBDatabase,
  failedIds: string[],
  requested: string | undefined,
) {
  const desktops: { id: string; library: string }[] = [];
  for (const id of failedIds) {
    const draft = (await readRow(db, ["extension-outbox", id], "pending")) as
      Draft | Uint8Array | undefined;
    if (draft && !(draft instanceof Uint8Array) && draft.native)
      desktops.push({ id, library: draft.destination.Local });
  }
  const active =
    desktops.find((draft) => draft.id === requested) ?? desktops[0];
  if (active) {
    needsNativeGrant = !(await api.permissions.contains(nativePermission));
    staged = active.id;
    desktopDestination = active.library;
  }
  return desktops;
}

/** Display receipt history and account for each unresolved capture.
 * @param db - Extension-owned storage.
 * @param library - Default local destination.
 * @param requested - Capture currently awaiting its receipt.
 */
async function show(db: IDBDatabase, library: string, requested?: string) {
  const failures: { ids: string[]; pending: string[]; full: boolean } = {
    ids: [],
    pending: [],
    full: false,
  };
  const receipts = (
    await replay(db, (id, error) => {
      failures.ids.push(id);
      failures.pending.push(
        id + (error ? " (" + describeFailure(error) + ")" : ""),
      );
      if (quotaBlocked(error)) failures.full = true;
    })
  ).map(
    (bytes) =>
      (
        JSON.parse(new TextDecoder().decode(bytes)) as {
          payload: { Receipt: LocalReceipt };
        }
      ).payload.Receipt,
  );
  renderReceipts(receipts);
  const receipt = receipts.find((value) => value.capture === requested);
  (document.querySelector("#library-id") as HTMLElement).textContent =
    "Browser library ID: " + library;
  output.textContent = receipt
    ? desktopDestination
      ? "Saved in desktop library " + receipt.destination.Local + "."
      : "Saved in extension library."
    : "Ready to save.";
  if (failures.pending.length)
    output.textContent =
      (receipt ? output.textContent + " · " : "") +
      "Queued for retry: " +
      failures.pending.join(", ");
  if (failures.full)
    output.textContent +=
      " · Browser storage is full. Free device storage, then reopen Openpaper to retry the queued capture.";
  const desktops = await recoverDesktop(db, failures.ids, requested);
  if (desktops.length)
    throw new Error(
      "Unconfirmed desktop captures: " +
        desktops.map((draft) => draft.id + " in " + draft.library).join(", ") +
        ". " +
        failures.pending.join(", "),
    );
  if (requested && desktopDestination && !receipt)
    throw new Error(
      "Desktop library " +
        desktopDestination +
        " has no confirmed receipt. " +
        failures.pending.join(", "),
    );
}

/** Reconcile durable receipts and reopen capture controls when the queue permits it.
 * @param userInitiated - Whether native access can be requested in this gesture.
 */
async function recover(userInitiated = false) {
  retry.disabled = true;
  try {
    if (
      userInitiated &&
      staged &&
      desktopDestination &&
      (needsNativeGrant || usesFirefoxConsent()) &&
      !(await requestCaptureConsent(api, "desktop"))
    ) {
      throw new Error(
        "Desktop host access was declined for " +
          desktopDestination +
          ". Allow access to retry this capture.",
      );
    }
    if (userInitiated) needsNativeGrant = false;
    await withLibrary((db, library) => show(db, library, staged));
    staged = undefined;
    retry.hidden = true;
    enableSave(true);
  } catch (error) {
    offerRetry(error);
  } finally {
    retry.disabled = false;
  }
}

/** Format a browser rejection without requiring an Error instance.
 * @param error - Reason supplied by a browser or capture operation.
 * @returns Original rejection text shown in the popup.
 */
function describeFailure(error: unknown) {
  return String(error);
}

/** Keep Retry visible when opening or publishing failed.
 * @param error - Failure that should accompany the recovery action.
 */
function offerRetry(error: unknown) {
  output.textContent =
    (staged
      ? "Capture " + staged + " is queued for retry. "
      : "Library unavailable. ") +
    "Choose Retry to check saved receipts. " +
    String(error);
  retry.hidden = false;
}

/** Keep selected desktop and attachment information beside the everyday save action. */
function showSaveOptions() {
  const desktop = desktopInput.value.trim();
  const dest = document.querySelector("#capture-destination") as HTMLElement;
  const file = document.querySelector("#capture-attachment") as HTMLElement;
  dest.textContent = desktop
    ? "Save to desktop library " + desktop
    : "Save to your extension library on this device.";
  file.textContent = picker.files[0]
    ? "Attachment: " + picker.files[0].name
    : "";
  const active = !!(desktop || picker.files[0] || urlInput.value);
  (document.querySelector("#options-active") as HTMLElement).textContent =
    active ? "Clear the fields to collapse these options." : "";
  if (active) options.open = true;
  if (!options.open && result.parentElement === manual) quick.append(result);
}

/** Freeze the chosen source and attachment before replaying the staged capture.
 * @param collect - Deferred URL or active-page read, following any permission request.
 */
async function save(collect: () => Page | Promise<Page>) {
  if (staged || !retry.hidden) return;
  enableSave(false);
  try {
    const file = picker.files[0];
    const desktop = desktopInput.value.trim();
    desktopDestination = desktop;
    if (desktop && !(await requestCaptureConsent(api, "desktop")))
      throw new Error(
        "Desktop host access was declined. Allow it to save to the desktop, or clear the desktop library ID to save in the extension.",
      );
    const page = await collect();
    await withLibrary(async (db, library) => {
      staged = await stagePage(db, desktop ? { desktop } : library, {
        ...page,
        ...(file ? { file } : {}),
      });
      if (picker.files[0] === file) picker.value = "";
      showSaveOptions();
      output.textContent = "Queued in extension storage";
      await show(db, library, staged);
      staged = undefined;
    });
  } catch (error) {
    if (staged) {
      offerRetry(error);
      return;
    }
    output.textContent = quotaBlocked(error)
      ? "Browser storage is full. Choose a smaller attachment or free device storage, then save again."
      : String(error);
  } finally {
    enableSave(!staged);
  }
}

/** Read only the active page using its temporary toolbar-granted access.
 * @param readerTab - Destination tab excluded from its own source capture.
 * @returns Isolated page snapshot and selections.
 */
async function collectPage(readerTab?: number) {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  const unavailable =
    "Page unavailable. Use Save URL for an HTTP or HTTPS address.";
  if (tab?.id === undefined) throw new Error(unavailable);
  requireNormalTab(tab);
  if (tab.id === readerTab)
    throw Error("Open an article in another tab to send it to this reader.");
  const [frame] = await api.scripting
    .executeScript({
      target: { tabId: tab.id },
      func: readActivePage,
    })
    .catch((error: unknown) => {
      if (
        /missing host permission|cannot access contents of/i.test(
          String((error as { message?: unknown } | null | undefined)?.message),
        )
      )
        throw new Error(
          "Page access is unavailable. Open Openpaper from the toolbar on this page and try again, or enter its address and choose Save URL.",
        );
      throw error;
    });
  if (!frame?.result) throw new Error(unavailable);
  if (frame.result === "reader") throw Error(readerHelp);
  return frame.result;
}

try {
  const reader = document.querySelector<HTMLElement>("#reader-actions");
  if (reader && exposedApi?.scripting)
    void mountReaderPopup(reader, collectPage);
  desktopInput.oninput = showSaveOptions;
  picker.onchange = showSaveOptions;
  urlInput.oninput = showSaveOptions;
  options.ontoggle = showSaveOptions;
  showSaveOptions();
  retry.onclick = async () => {
    await recover(true);
    output.scrollIntoView({ block: "nearest" });
  };
  (document.querySelector("#page") as HTMLButtonElement).onclick = () => {
    quick.append(result);
    return save(collectPage);
  };
  const form = document.querySelector("form") as HTMLFormElement;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (staged || !retry.hidden) return;
    const submit = form.querySelector("button") as HTMLButtonElement;
    const restoreFocus = document.activeElement === submit;
    manual.append(result);
    await save(() => ({ url: urlInput.value }));
    if (
      restoreFocus &&
      !submit.disabled &&
      document.activeElement === document.body
    )
      submit.focus({ preventScroll: true });
    output.scrollIntoView({ block: "nearest" });
  };
  await recover();
} catch (error) {
  output.textContent = String(error);
}
