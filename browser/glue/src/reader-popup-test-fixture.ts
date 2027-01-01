import { tagControls } from "./reader-popup-tag-test-controls";
import { mountReaderPopup } from "./reader-popup";
import type { PageSnapshot } from "./extension-page";
import type { ReaderLink } from "./extension-reader-link";

const link: ReaderLink = {
  tabId: 4,
  documentId: "original",
  marker: "invitation",
  nonce: "link",
  origin: "https://reader.example",
  identity: {
    server: "server",
    account: "account",
    library: "library",
    epoch: "epoch",
    device: "device",
  },
};
const page = {
  title: "Open roads",
  url: "https://article.example/path",
  text: "Roads in spring",
  selections: [],
};
const draft = { ...page, id: "capture:1" };

export const readerExample = { link, page, draft };

const button = (hidden = true) => ({
  onclick: async () => {},
  focus: () => {},
  disabled: true,
  hidden,
  textContent: "",
});
/** Set up a new popup as if reopened after an extension lifecycle event.
 * @param collect - Toolbar source reader.
 * @returns Live controls plus a mount function for the current profile.
 */
export function readerPopupFixture(
  collect: (readerTab: number) => Promise<PageSnapshot>,
) {
  const send = button(),
    archive = button(),
    connect = button(false),
    disconnect = button(false),
    remove = button(false);
  const target = { textContent: "" },
    code = { textContent: "", title: "" },
    identifier = { textContent: "" },
    message = { textContent: "", scrollIntoView: () => {}, focus: () => {} };
  const stop = { open: false, hidden: true };
  const folders = folderControls();
  const tags = tagControls(button);
  const controls = new Map<string, unknown>([
    ...folders.elements,
    ...tags.elements,
    ["#reader-send", send],
    ["#reader-archive", archive],
    ["#reader-library", { hidden: true }],
    ["#reader-code", code],
    ["#reader-identifier", identifier],
    ["#reader-link", connect],
    ["#reader-unlink", disconnect],
    ["#reader-remove", remove],
    ["#reader-target", target],
    ["#reader-message", message],
    ["#reader-stop", stop],
  ]);
  const panel = {
    isConnected: true,
    hidden: true,
    querySelector: (selector: string) => controls.get(selector),
  };
  const focused = trackFocus(controls);
  const mount = (onSend?: () => void) =>
    mountReaderPopup(panel as unknown as HTMLElement, collect, onSend);
  return {
    ...folders,
    tags,
    controls,
    focused,
    mount,
    panel,
    send,
    archive,
    code,
    identifier,
    connect,
    disconnect,
    remove,
    target,
    message,
    stop,
  };
}

/** Build the selector controls for a fresh popup.
 * @returns Observable folder controls and their DOM IDs.
 */
function folderControls() {
  const choose = button(),
    previous = button(),
    next = button(),
    save = button(),
    cancel = button();
  const picker = { hidden: true };
  const selection = { textContent: "" };
  const select = {
    isConnected: true,
    value: "",
    disabled: false,
    onchange: () => {},
    focus: () => {},
    replaceChildren: () => {},
    add: () => {},
    ownerDocument: { createElement: () => ({ textContent: "", value: "" }) },
  };
  const elements: [string, unknown][] = [
    ["#reader-folder-picker", picker],
    ["#reader-choose-folder", choose],
    ["#reader-folder", select],
    ["#reader-folder-next", next],
    ["#reader-folder-previous", previous],
    ["#reader-folder-save", save],
    ["#reader-folder-cancel", cancel],
    ["#reader-folder-selection", selection],
  ];
  return {
    choose,
    previous,
    next,
    save,
    cancel,
    picker,
    selection,
    select,
    elements,
  };
}

/** Record the latest focus transfer to an enabled visible control.
 * @param elements - Focusable elements mounted in the test popup.
 * @returns A reader for the control that received focus.
 */
function trackFocus(elements: Map<string, unknown>) {
  let active: unknown;
  for (const node of elements.values()) {
    const control = node as {
      focus?: () => void;
      disabled?: boolean;
      hidden?: boolean;
    };
    if (control.focus)
      control.focus = () => {
        if (!control.disabled && !control.hidden) active = control;
      };
  }
  return () => active;
}
