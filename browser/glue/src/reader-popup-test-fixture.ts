import { mountReaderPopup } from "./reader-popup";
import type { readActivePage } from "./extension-page";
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

/** Set up a new popup as if reopened after an extension lifecycle event.
 * @param collect - Toolbar source reader.
 * @returns Live controls plus a mount function for the current profile.
 */
export function readerPopupFixture(
  collect: (readerTab: number) => Promise<ReturnType<typeof readActivePage>>,
) {
  const button = () => ({
    onclick: async () => {},
    disabled: true,
    hidden: true,
    textContent: "",
  });
  const send = button(),
    connect = button(),
    disconnect = button(),
    remove = button();
  const target = { textContent: "" },
    message = { textContent: "", scrollIntoView: () => {} };
  const stop = { open: false, hidden: true };
  const controls = new Map<string, unknown>([
    ["#reader-send", send],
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
  const mount = () =>
    mountReaderPopup(panel as unknown as HTMLElement, collect);
  return {
    mount,
    panel,
    send,
    connect,
    disconnect,
    remove,
    target,
    message,
    stop,
  };
}
