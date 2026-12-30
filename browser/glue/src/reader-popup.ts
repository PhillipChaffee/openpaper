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
  readerSetting,
  setReaderLink,
  type ReaderLink,
} from "./extension-reader-link";
import type { readActivePage } from "./extension-page";

type Collect = (
  readerTab: number,
) => Promise<ReturnType<typeof readActivePage>>;
type Action = "open" | "link" | "disconnect" | "send" | "remove";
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
      if (!panel.isConnected) throw Error("The popup closed.");
    },
  };
}

/** Read both the current link and the frozen draft without delivering anything.
 * @param panel - Popup owning the reader controls.
 * @param db - Extension profile database.
 * @returns Destination and pending identity shown to the user.
 */
async function state(panel: HTMLElement, db: IDBDatabase) {
  const { generation, link } = await readerSetting(db);
  const pending = link
    ? await readPendingCapture(db, view(panel, link))
    : undefined;
  return { generation, link, pending };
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
  if (operation.action === "remove") {
    if (!pending) throw Error(changed);
    await discardConnectedCapture(db, selected, pending.id);
    return "Pending copy removed.";
  }
  let draft = pending;
  if (!draft) {
    const { text, url, title } = await operation.collect(link.tabId);
    draft = await stageConnectedCapture(db, selected, {
      title: title || new URL(url).hostname,
      text,
      url,
    });
  }
  try {
    await sendLinkedCapture(db, selected, {
      id: draft.id,
      deliver: (body) => deliverToReader(link, body),
    });
    return "Saved to your reader.";
  } catch (error) {
    if (error instanceof CaptureConsentError) throw error;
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
    link: button("#reader-link"),
    disconnect: button("#reader-unlink"),
    remove: button("#reader-remove"),
    stop: root.querySelector("#reader-stop") as HTMLDetailsElement,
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
  ui.link.textContent = proposal ? "Confirm link" : "Link this reader";
  ui.disconnect.textContent = proposal ? "Cancel" : "Disconnect";
  ui.disconnect.hidden = !proposal && (!link || !!pending);
  ui.send.hidden = !link || !!proposal;
  ui.send.textContent = pending ? "Retry send" : "Send page text to reader";
  ui.stop.hidden = !pending || !!proposal;
  ui.stop.open = false;
  if (pending && !proposal)
    ui.target.textContent += " — Pending article “" + pending.title + "”";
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
  const fresh = await state(panel, db);
  if (
    fresh.generation !== snapshot?.generation ||
    fresh.pending?.id !== snapshot.pending?.id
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

/** Serialize profile-wide selection changes and close storage on every outcome.
 * @param popup - User-visible state.
 * @param action - Requested action or initial load.
 */
async function run(popup: Popup, action: Action) {
  const { ui } = popup;
  const buttons = [ui.send, ui.link, ui.disconnect, ui.remove];
  if (action !== "open" && ui.link.disabled) return;
  for (const button of buttons) button.disabled = true;
  ui.message.textContent = action === "send" ? "Sending…" : "";
  try {
    if (action === "send" && popup.snapshot?.link && !popup.proposal)
      await requestCaptureConsent(api, "reader");
    ui.message.textContent = await navigator.locks.request(
      "openpaper-linked-reader",
      async () => {
        const { db } = await openLibrary();
        try {
          return await perform(popup, db, action);
        } finally {
          try {
            popup.snapshot = undefined;
            popup.snapshot = await state(popup.panel, db);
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
    if (action === "send") ui.message.scrollIntoView({ block: "nearest" });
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
  const { ui } = popup;
  ui.link.onclick = () => run(popup, "link");
  ui.disconnect.onclick = () => run(popup, "disconnect");
  ui.send.onclick = () => run(popup, "send");
  ui.remove.onclick = () => run(popup, "remove");
  await run(popup, "open");
}
