import {
  readPopupState,
  requireSameSelection,
  requireReader,
} from "./reader-popup-state";
import { api, openLibrary } from "./client";
import {
  requestCaptureConsent,
  requireCaptureConsent,
} from "./capture-consent";
import {
  actions,
  controls,
  finishPickerAction,
  render,
  requirePendingDisplay,
  requireDestinationDisplay,
  type Action,
  type Popup,
} from "./reader-popup-view";
import { publish } from "./reader-popup-delivery";
import {
  inspectReader,
  setReaderLink,
  type ReaderLink,
} from "./extension-reader-link";
import { changed, pendingHelp, confirmReader } from "./reader-popup-link";
const folderPageAction = (action: Action) =>
  action === "choose" || action === "next" || action === "previous";
const tagPageAction = (action: Action) =>
  action === "tagChoose" || action === "tagNext" || action === "tagPrevious";
const cancelAction = (action: Action) =>
  action === "cancel" || action === "tagCancel";
const closed = "The popup closed.";
type ReaderPopup = Popup & { onSend: () => void };

/** Bind each button to the exact selection it displayed at render time.
 * @param popup - Reader controls and their most recent destination.
 */
function bind(popup: ReaderPopup) {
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

/** Revalidate before a click can change a link or act on a pending article.
 * @param popup - Controls and selection displayed before taking the lock.
 * @param db - Extension database.
 * @param action - Requested popup action.
 * @returns Message for the live region.
 */
async function perform(popup: Popup, db: IDBDatabase, action: Action) {
  const { proposal, panel, snapshot } = popup;
  if (action === "open") return "";
  const folderPage = folderPageAction(action);
  const tagPage = tagPageAction(action);
  const needsInvitation =
    ["archive", "save", "tagSave"].includes(action) || folderPage || tagPage;
  const fresh = await readPopupState(panel, db, needsInvitation);
  requireSameSelection(fresh, snapshot);
  if (needsInvitation && !fresh.filingAvailable) throw Error(changed);
  popup.proposal = undefined;
  if (folderPage) {
    await popup.ui.folders.load(requireReader(fresh), fresh, action);
    return "";
  }
  if (tagPage) {
    requireDestinationDisplay(popup);
    await popup.ui.tags.load(requireReader(fresh), fresh, action);
    return "";
  }
  if (cancelAction(action)) {
    popup.ui.tags.clear();
    popup.ui.folders.clear();
    return "";
  }
  if (action === "save" || action === "tagSave") {
    return saveWithSelection(popup, db, { link: requireReader(fresh), action });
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
  requirePendingDisplay(popup, fresh.pending);
  return publish(db, fresh, { panel, collect: popup.collect, action });
}

/** Recheck selected literal labels, then the invitation and both storage revisions.
 * @param popup - Controls that displayed the reviewed choices.
 * @param db - Database under the profile lock.
 * @param save - Current invitation and explicit filing gesture.
 * @param save.link - Reader whose choices were reviewed.
 * @param save.action - Explicit picker confirmation.
 * @returns Verified delivery or a durable pending outcome.
 */
async function saveWithSelection(
  popup: Popup,
  db: IDBDatabase,
  save: { link: ReaderLink; action: "tagSave" | "save" },
) {
  const { action, link } = save;
  const { ui, panel, collect } = popup;
  const reviewed =
    action === "tagSave"
      ? await ui.tags.verify(link)
      : await ui.folders.verify(link);
  if (action === "tagSave") await requireCaptureConsent(api, "reader");
  const confirmed = await readPopupState(panel, db, true);
  // The invitation lookup may outlive the Firefox grant. The profile lock still
  // owns the link and queue while the final consent query is in flight.
  if (action === "tagSave") await requireCaptureConsent(api, "reader");
  requireSameSelection(confirmed, popup.snapshot);
  if (!confirmed.filingAvailable) throw Error(changed);
  if (action === "tagSave") requireDestinationDisplay(popup);
  reviewed.check();
  ui.folders.clear();
  ui.tags.clear();
  return publish(db, confirmed, { panel, collect, action: reviewed.selection });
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

/** Perform the gesture under the profile lock and refresh its destination even after denial.
 * @param popup - Popup displaying this profile and selection.
 * @param action - Click bound to the previous render.
 * @param denial - Existing feedback from Firefox before acquiring the lock.
 * @returns Feedback to announce after storage is closed.
 */
async function lockedAction(
  popup: Popup,
  action: Action,
  denial: string | undefined,
) {
  const displayed = popup.snapshot;
  const { db } = await openLibrary();
  try {
    let message;
    try {
      message = denial ?? (await perform(popup, db, action));
    } finally {
      popup.snapshot = undefined;
      popup.snapshot = await readPopupState(popup.panel, db, !popup.proposal);
    }
    if (folderPageAction(action) || tagPageAction(action)) {
      requireSameSelection(popup.snapshot, displayed);
      if (!popup.snapshot.filingAvailable) throw Error(changed);
    }
    return message;
  } finally {
    db.close();
  }
}

/** Serialize profile-wide selection changes and close storage on every outcome.
 * @param popup - User-visible state.
 * @param action - Requested action or initial load.
 */
async function run(popup: ReaderPopup, action: Action) {
  const { ui } = popup;
  const pendingTagAction =
    !ui.pendingTags.hidden && ["send", "remove"].includes(action);
  const buttons = actions.map((name) => ui[name]);
  const sending =
    action === "send" ||
    action === "archive" ||
    action === "save" ||
    action === "tagSave";
  if (sending) popup.onSend();
  ui.folders.select.disabled = true;
  ui.tags.lock();
  for (const button of buttons) button.disabled = true;
  ui.message.textContent = sending ? "Sending…" : "";
  try {
    const denial = sending ? await readerConsentMessage() : undefined;
    if (denial !== undefined) popup.snapshot = undefined;
    ui.message.textContent = await navigator.locks.request(
      "openpaper-linked-reader",
      () => lockedAction(popup, action, denial),
    );
  } catch (error) {
    popup.proposal = undefined;
    ui.folders.clear();
    ui.tags.clear();
    ui.message.textContent =
      error instanceof Error
        ? error.message
        : "Could not open the linked reader.";
  } finally {
    for (const button of buttons) button.disabled = !popup.snapshot;
    render(popup);
    bind(popup);
    if (
      pendingTagAction ||
      action.startsWith("tag") ||
      ["choose", "next", "previous", "cancel", "save"].includes(action)
    )
      finishPickerAction(ui, action);
    else if (sending) ui.message.scrollIntoView({ block: "nearest" });
  }
}

/** Enable explicit reader linking and durable, user-initiated page delivery.
 * @param panel - Packaged web reader section.
 * @param collect - Existing top-level page capture with active-tab permission.
 * @param onSend - Synchronous notification before requesting sharing permission.
 */
export async function mountReaderPopup(
  panel: HTMLElement,
  collect: Popup["collect"],
  onSend: () => void = () => {},
) {
  const popup: ReaderPopup = {
    onSend,
    panel,
    collect,
    ui: controls(panel),
    snapshot: undefined,
    proposal: undefined,
  };
  panel.hidden = false;
  await run(popup, "open");
}
