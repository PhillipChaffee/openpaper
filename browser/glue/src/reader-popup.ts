import { api, openLibrary } from "./client";
import { CaptureConsentError, requestCaptureConsent } from "./capture-consent";
import {
  discardConnectedCapture,
  readPendingCapture,
  sendLinkedCapture,
  stageConnectedCapture,
  type LinkedCaptureView,
} from "./connected-capture";
import {
  deliverToReader,
  inspectReader,
  readerInvitationMatches,
  readerSetting,
  setReaderLink,
  type ReaderLink,
} from "./extension-reader-link";
import type { PageSnapshot } from "./extension-page";

type Collect = (readerTab: number) => Promise<PageSnapshot>;
const actions = ["link", "disconnect", "send", "archive", "remove"] as const;
type Action = "open" | (typeof actions)[number];
const libraryCodeLength = 6;
const closed = "The popup closed.";
const changed =
  "The reader or pending article changed. Review the destination and try again.";
const guidance =
  "In your signed-in reader, allow extension saves in that tab. Then open this extension there.";
const pendingHelp =
  "Retry or remove the pending copy before switching libraries.";

/** Select a single delivery destination with a liveness fence owned by this popup.
 * @param panel - Extension popup root.
 * @param link - Confirmed origin and reader invitation.
 * @returns Extension-local outbox address.
 */
function view(panel: HTMLElement, link: ReaderLink): LinkedCaptureView {
  return {
    identity: link.identity,
    linkedOrigin: link.origin,
    check: () => {
      if (!panel.isConnected) throw Error(closed);
    },
  };
}

/** Read both the current link and the frozen draft without delivering anything.
 * @param panel - Popup owning the reader controls.
 * @param db - Extension profile database.
 * @param checkInvitation - Check the live document only when offering or starting a new Archive save.
 * @returns Destination, pending identity and availability of fresh Archive filing.
 */
async function state(
  panel: HTMLElement,
  db: IDBDatabase,
  checkInvitation: boolean,
) {
  const { generation, link } = await readerSetting(db);
  const pending = link
    ? await readPendingCapture(db, view(panel, link))
    : undefined;
  const archiveAvailable =
    checkInvitation &&
    !!link &&
    !pending &&
    (await readerInvitationMatches(link));
  return { generation, link, pending, archiveAvailable };
}

type Snapshot = Awaited<ReturnType<typeof state>>;

/** Permit a new sign-in to recover its own queue without redirecting a draft.
 * @param old - Previous reader.
 * @param next - Reader selected for linking.
 * @returns Whether the pending copy has exactly the same destination and epoch.
 */
function sameQueue(old: ReaderLink, next: ReaderLink) {
  return (
    old.origin === next.origin &&
    old.identity.server === next.identity.server &&
    old.identity.account === next.identity.account &&
    old.identity.library === next.identity.library &&
    old.identity.epoch === next.identity.epoch
  );
}

/** Validate the tab a second time after the user has seen its origin.
 * @param db - Extension database.
 * @param snapshot - Destination and version displayed by the popup.
 * @param proposal - User-visible invitation from the first click.
 */
async function confirm(
  db: IDBDatabase,
  snapshot: Snapshot,
  proposal: ReaderLink,
) {
  const fresh = await inspectReader();
  if (
    proposal.tabId !== fresh.tabId ||
    proposal.documentId !== fresh.documentId ||
    proposal.origin !== fresh.origin ||
    proposal.marker !== fresh.marker
  )
    throw Error(changed);
  if (snapshot.pending && snapshot.link && !sameQueue(snapshot.link, fresh))
    throw Error(pendingHelp);
  await setReaderLink(db, snapshot.generation, fresh);
}

/** Remove only the displayed draft with its original filing.
 * @param db - Extension profile database.
 * @param selected - Confirmed reader destination.
 * @param pending - Draft revalidated inside the popup lock.
 * @returns Status after the removal commits.
 */
async function removePending(
  db: IDBDatabase,
  selected: LinkedCaptureView,
  pending: Snapshot["pending"],
) {
  if (!pending) throw Error(changed);
  if (pending.filing)
    await discardConnectedCapture(db, selected, pending.id, pending.filing);
  else await discardConnectedCapture(db, selected, pending.id);
  return "Pending copy removed.";
}

/** Deliver a new capture or retry just the ID shown in the popup.
 * @param db - Extension profile database.
 * @param snapshot - Selection rechecked inside the popup lock.
 * @param operation - Action context for collecting and delivering page text.
 * @param operation.panel - Controls belonging to this popup instance.
 * @param operation.collect - Toolbar-authorized top-level page reader.
 * @param operation.action - Explicitly chosen action.
 * @returns Outcome to display after the queue has been reread.
 */
async function publish(
  db: IDBDatabase,
  snapshot: Snapshot,
  operation: { panel: HTMLElement; collect: Collect; action: Action },
) {
  const { link, pending } = snapshot;
  if (!link) throw Error(changed);
  const selected = view(operation.panel, link);
  if (operation.action === "remove")
    return removePending(db, selected, pending);
  let draft = pending;
  if (!draft) {
    const { text, url, title } = await operation.collect(link.tabId);
    const article = {
      title: title || new URL(url).hostname,
      text,
      url,
    };
    draft =
      operation.action === "archive"
        ? await stageConnectedCapture(db, selected, article, "archive")
        : await stageConnectedCapture(db, selected, article);
  }
  try {
    await sendLinkedCapture(db, selected, {
      id: draft.id,
      ...(draft.filing ? { filing: draft.filing } : {}),
      deliver: (body) => deliverToReader(link, body),
    });
    if (pending?.filing) return "Original Archive save confirmed.";
    return draft.filing ? "Saved to Archive." : "Saved to your reader.";
  } catch (error) {
    if (error instanceof CaptureConsentError) throw error;
    if (draft.filing)
      return "Archive save pending. Keep the same reader open or link it again, then retry. An older reader may need an update.";
    return "Save not confirmed. Check the reader tab and link it again if needed, then retry.";
  }
}

/** Bind the popup markup independently from the existing local and desktop queue.
 * @param root - Reader section in the extension.
 * @returns Named controls for the linked reader.
 */
function controls(root: HTMLElement) {
  const button = (id: string) => root.querySelector(id) as HTMLButtonElement;
  return {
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
  ui.disconnect.hidden = !proposal && (!link || !!pending);
  ui.send.hidden = !link || !!proposal;
  ui.archive.hidden = ui.send.hidden || !snapshot?.archiveAvailable;
  ui.send.textContent = pending?.filing
    ? "Retry archive"
    : pending
      ? "Retry send"
      : "Send page text to reader";
  ui.stop.hidden = !pending || !!proposal;
  ui.stop.open = false;
  if (pending && !proposal)
    ui.target.textContent +=
      (pending.filing ? " — Pending Archive save “" : " — Pending article “") +
      pending.title +
      "”";
  bind(popup);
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

/** Revalidate before a click can change a link or act on a pending article.
 * @param popup - Controls and selection displayed before taking the lock.
 * @param db - Extension database.
 * @param action - Requested popup action.
 * @returns Message for the live region.
 */
async function perform(popup: Popup, db: IDBDatabase, action: Action) {
  const { proposal, panel, snapshot } = popup;
  if (action === "open") return "";
  const fresh = await state(panel, db, action === "archive");
  if (
    fresh.generation !== snapshot?.generation ||
    fresh.pending?.id !== snapshot.pending?.id ||
    fresh.pending?.filing !== snapshot.pending?.filing ||
    (action === "archive" && !fresh.archiveAvailable)
  )
    throw Error(changed);
  popup.proposal = undefined;
  if (action === "link") {
    if (!proposal) {
      popup.proposal = await inspectReader();
      return "Check the reader address above before confirming.";
    }
    await confirm(db, fresh, proposal);
    return "Linked. Leave the reader tab open and choose an article in another tab.";
  }
  if (action === "disconnect") {
    if (proposal) return "";
    if (fresh.pending) throw Error(pendingHelp);
    await setReaderLink(db, fresh.generation, null);
    return "Reader disconnected.";
  }
  return publish(db, fresh, { panel, collect: popup.collect, action });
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
  const sending = action === "send" || action === "archive";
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
    ui.message.textContent =
      error instanceof Error
        ? error.message
        : "Could not open the linked reader.";
  } finally {
    render(popup);
    for (const button of buttons) button.disabled = !popup.snapshot;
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
