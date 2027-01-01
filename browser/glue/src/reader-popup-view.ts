import { changed } from "./reader-popup-link";
import type { Snapshot } from "./reader-popup-state";
import { FolderPicker } from "./reader-popup-folders";
import { TagPicker } from "./reader-popup-tags";
import { isCaptureFolderId } from "./connected-capture-filing";
import { isCaptureTagFiling } from "./connected-capture-tags";
import type { ReaderLink } from "./extension-reader-link";
import type { PageSnapshot } from "./extension-page";
type Collect = (readerTab: number) => Promise<PageSnapshot>;
export const actions = [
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
  "tagChoose",
  "tagPrevious",
  "tagNext",
  "tagSave",
  "tagCancel",
] as const;
export type Action = "open" | (typeof actions)[number];
const libraryCodeLength = 6;
const guidance =
  "In your signed-in reader, allow extension saves in that tab. Then open this extension there.";
/** Bind the popup markup independently from the existing local and desktop queue.
 * @param root - Reader section in the extension.
 * @returns Named controls for the linked reader.
 */
export function controls(root: HTMLElement) {
  const button = (id: string) => root.querySelector(id) as HTMLButtonElement;
  const folders = new FolderPicker(root);
  const tags = new TagPicker(root);
  return {
    folders,
    tags,
    ...tags.buttons,
    pendingTags: root.querySelector(
      "#reader-pending-tags",
    ) as HTMLDetailsElement,
    names: root.querySelector("#reader-pending-tag-names") as HTMLElement,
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

export type Popup = {
  panel: HTMLElement;
  collect: Collect;
  ui: ReturnType<typeof controls>;
  snapshot: Snapshot | undefined;
  proposal: ReaderLink | undefined;
};

/** Present exactly the live destination or the invitation being confirmed.
 * @param popup - Current state and controls.
 */
export function render(popup: Popup) {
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
  const revision =
    !proposal && snapshot?.filingAvailable ? snapshot : undefined;
  const folders = ui.folders.show(revision);
  const tags = ui.tags.show(revision);
  const picking = folders || tags;
  ui.link.hidden = picking;
  ui.disconnect.hidden = picking || (!proposal && (!link || !!pending));
  ui.send.hidden = picking || !link || !!proposal;
  ui.archive.hidden = ui.send.hidden || !snapshot?.filingAvailable;
  ui.choose.hidden = ui.archive.hidden;
  ui.tagChoose.hidden = ui.archive.hidden;
  renderPending(ui, proposal ? undefined : pending);
}

/** Describe the original article and filing on the explicit retry controls.
 * @param ui - Linked reader controls.
 * @param pending - Draft shown for this reader when no confirmation is open.
 */
function renderPending(ui: Popup["ui"], pending: Snapshot["pending"]) {
  const tagged = isCaptureTagFiling(pending?.filing);
  ui.pendingTags.open = false;
  ui.pendingTags.hidden = !tagged;
  ui.names.replaceChildren();
  if (tagged) {
    for (const name of pending.tagTitles ?? []) {
      const li = ui.names.ownerDocument.createElement("li");
      li.dir = "auto";
      li.textContent = name;
      ui.names.append(li);
    }
  }
  const [action, target] = pendingDescription(pending);
  ui.send.textContent = action;
  ui.target.textContent += target;
  ui.stop.hidden = !pending;
  ui.stop.open = false;
}

/** Name the exact pending operation and its article before retry or removal.
 * @param pending - Draft read from the selected queue.
 * @returns Button text and the suffix for the destination line.
 */
function pendingDescription(pending: Snapshot["pending"]) {
  if (!pending) return ["Send page text to reader", ""] as const;
  const article = "“" + pending.title + "”";
  if (isCaptureTagFiling(pending.filing))
    return [
      "Retry tagged save",
      " — Pending tagged Inbox save for article " + article,
    ] as const;
  if (isCaptureFolderId(pending.filing))
    return [
      "Retry folder save",
      " — Pending save to “" +
        (pending.folderTitle ?? "") +
        "” for article " +
        article,
    ] as const;
  if (pending.filing)
    return ["Retry archive", " — Pending Archive save " + article] as const;
  return ["Retry send", " — Pending article " + article] as const;
}

/** Match the displayed reader and library to the linked tab before sharing.
 * @param popup - Controls and destination displayed for this click.
 * @param suffix - Original article description on a pending retry.
 */
export function requireDestinationDisplay(popup: Popup, suffix = "") {
  const { panel, ui, snapshot } = popup;
  const link = snapshot?.link;
  if (
    !link ||
    ui.library.hidden ||
    panel.querySelector("#reader-target") !== ui.target ||
    panel.querySelector("#reader-library") !== ui.library ||
    panel.querySelector("#reader-code") !== ui.code ||
    panel.querySelector("#reader-identifier") !== ui.identifier ||
    ui.target.textContent !==
      link.origin + " · " + link.identity.account + suffix ||
    ui.code.title !== link.identity.library ||
    ui.code.textContent !==
      "Library " + link.identity.library.slice(-libraryCodeLength) ||
    ui.identifier.textContent !== "Library " + link.identity.library
  )
    throw Error(changed);
}

/** Require the reviewed article and exact literal tag disclosure before acting on a draft.
 * @param popup - The destination and controls displayed to the user.
 * @param pending - Draft reread inside the popup lock.
 */
export function requirePendingDisplay(
  popup: Popup,
  pending: Snapshot["pending"],
) {
  if (!isCaptureTagFiling(pending?.filing)) return;
  const { panel, ui } = popup;
  const [action, suffix] = pendingDescription(pending);
  requireDestinationDisplay(popup, suffix);
  if (
    ui.pendingTags.hidden ||
    ui.send.textContent !== action ||
    panel.querySelector("#reader-pending-tags") !== ui.pendingTags ||
    panel.querySelector("#reader-pending-tag-names") !== ui.names ||
    JSON.stringify(Array.from(ui.names.children, (li) => li.textContent)) !==
      JSON.stringify(pending.tagTitles)
  )
    throw Error(changed);
}

/** Restore keyboard navigation after a picker action and reveal its feedback.
 * @param ui - Controls rendered from the latest queue snapshot.
 * @param action - Finished user gesture.
 */
export function finishPickerAction(ui: Popup["ui"], action: Action) {
  const tagging = action.startsWith("tag");
  const save = tagging ? ui.tagSave : ui.save;
  const picker = tagging ? ui.tags : ui.folders;
  if (!(tagging ? ui.tagCancel : ui.cancel).hidden) {
    if (["tagSave", "save"].includes(action) && !save.disabled) save.focus();
    else picker.focus();
  } else {
    focusAfterPicker(ui, action);
  }
  if (ui.message.textContent) ui.message.scrollIntoView({ block: "nearest" });
}

/** Return focus to the initiating action or the next usable linked-reader control.
 * @param ui - Controls on the refreshed destination.
 * @param action - Picker or tagged pending action that just completed.
 */
function focusAfterPicker(ui: Popup["ui"], action: Action) {
  const origin = ["send", "remove"].includes(action)
    ? ui.send
    : action.startsWith("tag")
      ? ui.tagChoose
      : ui.choose;
  const control = [origin, ui.send, ui.link].find(
    (button) => !button.hidden && !button.disabled,
  );
  if (control) control.focus();
  else {
    ui.message.tabIndex = -1;
    ui.message.focus();
  }
}
