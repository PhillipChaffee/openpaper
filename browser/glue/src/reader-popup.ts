import { api, openLibrary } from "./client";
import { requestCaptureConsent } from "./capture-consent";
import { readPendingCapture } from "./connected-capture";
import { isCaptureFolderId } from "./connected-capture-filing";
import { FolderPicker } from "./reader-popup-folders";
import { publish, readerView } from "./reader-popup-delivery";
import {
  inspectReader,
  readerInvitationMatches,
  readerSetting,
  setReaderLink,
  type ReaderLink,
} from "./extension-reader-link";
import { changed, pendingHelp, confirmReader } from "./reader-popup-link";
import type { PageSnapshot } from "./extension-page";

type Collect = (readerTab: number) => Promise<PageSnapshot>;
const actions = [
  "link",
  "disconnect",
  "send",
  "archive",
  "remove",
  "choose",
  "previous",
  "next",
  "save",
  "cancel",
] as const;
type Action = "open" | (typeof actions)[number];
const libraryCodeLength = 6;
const closed = "The popup closed.";
const guidance =
  "In your signed-in reader, allow extension saves in that tab. Then open this extension there.";
/** Read both the current link and the frozen draft without delivering anything.
 * @param panel - Popup owning the reader controls.
 * @param db - Extension profile database.
 * @param checkInvitation - Check the live document only when offering or starting an explicit filing action.
 * @returns Destination, pending identity and availability of fresh Archive filing.
 */
async function state(
  panel: HTMLElement,
  db: IDBDatabase,
  checkInvitation: boolean,
) {
  const { generation, link } = await readerSetting(db);
  const pending = link
    ? await readPendingCapture(db, readerView(panel, link))
    : undefined;
  const filingAvailable =
    checkInvitation &&
    !!link &&
    !pending &&
    (await readerInvitationMatches(link));
  return { generation, link, pending, filingAvailable };
}

type Snapshot = Awaited<ReturnType<typeof state>>;

/** Bind the popup markup independently from the existing local and desktop queue.
 * @param root - Reader section in the extension.
 * @returns Named controls for the linked reader.
 */
function controls(root: HTMLElement) {
  const button = (id: string) => root.querySelector(id) as HTMLButtonElement;
  const folders = new FolderPicker(root);
  return {
    folders,
    ...folders.buttons,
    choose: button("#reader-choose-folder"),
    send: button("#reader-send"),
    archive: button("#reader-archive"),
    link: button("#reader-link"),
    disconnect: button("#reader-unlink"),
    remove: button("#reader-remove"),
    stop: root.querySelector("#reader-stop") as HTMLDetailsElement,
    library: root.querySelector("#reader-library") as HTMLElement,
    code: root.querySelector("#reader-code") as HTMLElement,
    identifier: root.querySelector("#reader-identifier") as HTMLElement,
    target: root.querySelector("#reader-target") as HTMLElement,
    message: root.querySelector("#reader-message") as HTMLElement,
  };
}

type Popup = {
  panel: HTMLElement;
  collect: Collect;
  ui: ReturnType<typeof controls>;
  snapshot: Snapshot | undefined;
  proposal: ReaderLink | undefined;
};

/** Present exactly the live destination or the invitation being confirmed.
 * @param popup - Current state and controls.
 */
function render(popup: Popup) {
  const { ui, snapshot, proposal } = popup;
  const link = snapshot?.link;
  const pending = snapshot?.pending;
  const target = proposal ?? link;
  ui.target.textContent = target
    ? target.origin + " · " + target.identity.account
    : guidance;
  ui.library.hidden = !target;
  const library = target?.identity.library;
  ui.code.textContent = library
    ? "Library " + library.slice(-libraryCodeLength)
    : "";
  ui.code.title = library ?? "";
  ui.identifier.textContent = library ? "Library " + library : "";
  ui.link.textContent = proposal ? "Confirm link" : "Link this reader";
  ui.disconnect.textContent = proposal ? "Cancel" : "Disconnect";
  const picking = ui.folders.show(
    !proposal && snapshot?.filingAvailable ? snapshot.generation : undefined,
  );
  ui.link.hidden = picking;
  ui.disconnect.hidden = picking || (!proposal && (!link || !!pending));
  ui.send.hidden = picking || !link || !!proposal;
  ui.archive.hidden = ui.send.hidden || !snapshot?.filingAvailable;
  ui.choose.hidden = ui.archive.hidden;
  renderPending(ui, proposal ? undefined : pending);
  bind(popup);
}

/** Describe the original article and filing on the explicit retry controls.
 * @param ui - Linked reader controls.
 * @param pending - Draft shown for this reader when no confirmation is open.
 */
function renderPending(ui: Popup["ui"], pending: Snapshot["pending"]) {
  ui.send.textContent = isCaptureFolderId(pending?.filing)
    ? "Retry folder save"
    : pending?.filing
      ? "Retry archive"
      : pending
        ? "Retry send"
        : "Send page text to reader";
  ui.stop.hidden = !pending;
  ui.stop.open = false;
  if (pending)
    ui.target.textContent +=
      (isCaptureFolderId(pending.filing)
        ? " — Pending save to “" +
          (pending.folderTitle ?? "") +
          "” for article “"
        : pending.filing
          ? " — Pending Archive save “"
          : " — Pending article “") +
      pending.title +
      "”";
}

/** Bind each button to the exact selection it displayed at render time.
 * @param popup - Reader controls and their most recent destination.
 */
function bind(popup: Popup) {
  const { ui, snapshot, proposal } = popup;
  for (const action of actions) {
    const button = ui[action];
    button.onclick = () => {
      if (button.disabled) return;
      if (!popup.panel.isConnected) {
        ui.message.textContent = closed;
        return;
      }
      if (
        button.hidden ||
        snapshot !== popup.snapshot ||
        proposal !== popup.proposal ||
        (action === "remove" && (!ui.stop.open || ui.stop.hidden))
      ) {
        ui.message.textContent =
          action === "disconnect" && snapshot?.pending ? pendingHelp : changed;
        return;
      }
      return run(popup, action);
    };
  }
}

/** Fence a pending action against the destination and original draft reviewed.
 * @param fresh - Queue reread inside the lock.
 * @param snapshot - Selection displayed before the gesture.
 */
function requireSameSelection(fresh: Snapshot, snapshot: Snapshot | undefined) {
  if (
    fresh.generation !== snapshot?.generation ||
    fresh.pending?.id !== snapshot.pending?.id ||
    fresh.pending?.filing !== snapshot.pending?.filing ||
    fresh.pending?.beginHash !== snapshot.pending?.beginHash ||
    fresh.pending?.folderTitle !== snapshot.pending?.folderTitle ||
    fresh.link?.marker !== snapshot.link?.marker ||
    fresh.link?.tabId !== snapshot.link?.tabId ||
    fresh.link?.documentId !== snapshot.link?.documentId ||
    fresh.link?.origin !== snapshot.link?.origin
  )
    throw Error(changed);
}

/** Require a reader for an action specific to that linked destination.
 * @param snapshot - Selection read inside the lock.
 * @returns Live link selected for the folder request.
 */
function requireReader(snapshot: Snapshot) {
  if (!snapshot.link) throw Error(changed);
  return snapshot.link;
}

/** Revalidate before a click can change a link or act on a pending article.
 * @param popup - Controls and selection displayed before taking the lock.
 * @param db - Extension database.
 * @param action - Requested popup action.
 * @returns Message for the live region.
 */
async function perform(popup: Popup, db: IDBDatabase, action: Action) {
  const { proposal, panel, snapshot } = popup;
  if (action === "open") return "";
  const folderPage =
    action === "choose" || action === "previous" || action === "next";
  const needsInvitation =
    action === "archive" || action === "save" || folderPage;
  const fresh = await state(panel, db, needsInvitation);
  requireSameSelection(fresh, snapshot);
  if (needsInvitation && !fresh.filingAvailable) throw Error(changed);
  popup.proposal = undefined;
  if (folderPage) {
    await popup.ui.folders.load(requireReader(fresh), fresh.generation, action);
    return "";
  }
  if (action === "cancel") {
    popup.ui.folders.clear();
    return "";
  }
  if (action === "save") {
    return saveToFolder(popup, db, requireReader(fresh));
  }
  if (action === "link") {
    if (proposal) return confirmReader(db, fresh, proposal);
    popup.proposal = await inspectReader();
    return "Check the reader address above before confirming.";
  }
  if (action === "disconnect") {
    if (proposal) return "";
    if (fresh.pending) throw Error(pendingHelp);
    await setReaderLink(db, fresh.generation, null);
    return "Reader disconnected.";
  }
  return publish(db, fresh, { panel, collect: popup.collect, action });
}

/** Recheck the reviewed folder and queue before capturing.
 * @param popup - Controls holding the explicit selection.
 * @param db - Profile database under the linked-reader lock.
 * @param link - Live reader whose local folders were shown.
 * @returns Verified delivery outcome for the selected folder.
 */
async function saveToFolder(popup: Popup, db: IDBDatabase, link: ReaderLink) {
  const folder = await popup.ui.folders.verify(link);
  const confirmed = await state(popup.panel, db, true);
  requireSameSelection(confirmed, popup.snapshot);
  if (!confirmed.filingAvailable) throw Error(changed);
  popup.ui.folders.requireDisplayed(folder);
  popup.ui.folders.clear();
  return publish(db, confirmed, {
    panel: popup.panel,
    collect: popup.collect,
    action: "save",
    folder,
  });
}

/** Request reader sharing during the click and retain any denial for the locked refresh.
 * @returns The rejection message when the requested sharing grant is unavailable.
 */
async function readerConsentMessage() {
  try {
    await requestCaptureConsent(api, "reader");
    return undefined;
  } catch (error) {
    return error instanceof Error
      ? error.message
      : "Could not request reader sharing permission.";
  }
}

/** Serialize profile-wide selection changes and close storage on every outcome.
 * @param popup - User-visible state.
 * @param action - Requested action or initial load.
 */
async function run(popup: Popup, action: Action) {
  const { ui } = popup;
  const buttons = actions.map((name) => ui[name]);
  const sending =
    action === "send" || action === "archive" || action === "save";
  ui.folders.select.disabled = true;
  for (const button of buttons) button.disabled = true;
  ui.message.textContent = sending ? "Sending…" : "";
  try {
    const denial = sending ? await readerConsentMessage() : undefined;
    if (denial !== undefined) popup.snapshot = undefined;
    ui.message.textContent = await navigator.locks.request(
      "openpaper-linked-reader",
      async () => {
        const { db } = await openLibrary();
        try {
          return denial ?? (await perform(popup, db, action));
        } finally {
          try {
            popup.snapshot = undefined;
            popup.snapshot = await state(popup.panel, db, !popup.proposal);
          } finally {
            db.close();
          }
        }
      },
    );
  } catch (error) {
    popup.proposal = undefined;
    ui.folders.clear();
    ui.message.textContent =
      error instanceof Error
        ? error.message
        : "Could not open the linked reader.";
  } finally {
    for (const button of buttons) button.disabled = !popup.snapshot;
    render(popup);
    if (action === "cancel" && !ui.choose.hidden) ui.choose.focus();
    if (!ui.cancel.hidden && !sending) ui.folders.focus();
    if (sending) ui.message.scrollIntoView({ block: "nearest" });
  }
}

/** Enable explicit reader linking and durable, user-initiated page delivery.
 * @param panel - Packaged web reader section.
 * @param collect - Existing top-level page capture with active-tab permission.
 */
export async function mountReaderPopup(panel: HTMLElement, collect: Collect) {
  const popup: Popup = {
    panel,
    collect,
    ui: controls(panel),
    snapshot: undefined,
    proposal: undefined,
  };
  panel.hidden = false;
  await run(popup, "open");
}
