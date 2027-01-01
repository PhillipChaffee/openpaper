import {
  isCaptureFolderId,
  isCaptureFolderTitle,
} from "./connected-capture-filing";
import { readerFolderPage, type ReaderLink } from "./extension-reader-link";
import { folderPageSize } from "./linked-folder-protocol";

export type FolderChoice = { id: `folder:${string}`; title: string };
type Page = Awaited<ReturnType<typeof readerFolderPage>>;
type Browsing = {
  generation: number;
  offset: number;
  page: Page;
  selection?: FolderChoice;
};
const empty = "No folders on this page.";
const choose = "Choose a folder";
const stale = "The folder changed. Choose it again before saving.";

/** Bind a popup-local, single-page picker to the reviewed reader generation.
 * @param root - Linked reader controls.
 * @returns Browsing controls and operations for explicit paging and final review.
 */
export function folderPicker(root: HTMLElement) {
  const get = (id: string) =>
    root.querySelector("#reader-folder" + id) as HTMLElement;
  const select = get("") as HTMLSelectElement;
  const panel = get("-picker");
  const label = get("-selection");
  const button = (id: string) => get(id) as HTMLButtonElement;
  const buttons = {
    previous: button("-previous"),
    next: button("-next"),
    save: button("-save"),
    cancel: button("-cancel"),
  };
  let browsing: Browsing | undefined;

  function clear() {
    browsing = undefined;
    panel.hidden = true;
    label.textContent = "";
    select.replaceChildren();
  }

  function renderPage(current: Browsing) {
    select.replaceChildren();
    for (const item of [{ id: "", title: choose }, ...current.page.choices]) {
      const option = select.ownerDocument.createElement("option");
      option.textContent = item.title;
      option.value = item.id;
      select.add(option);
    }
    select.value = "";
    label.textContent = current.page.choices.length ? "" : empty;
    select.onchange = () => {
      if (select.disabled || current !== browsing || !root.isConnected) return;
      const item = current.page.choices.find(({ id }) => id === select.value);
      if (
        item &&
        isCaptureFolderId(item.id) &&
        isCaptureFolderTitle(item.title)
      ) {
        current.selection = { id: item.id, title: item.title };
      } else delete current.selection;
      label.textContent = current.selection?.title ?? "";
      buttons.save.disabled = !current.selection;
    };
  }

  async function load(
    link: ReaderLink,
    generation: number,
    action: "choose" | "next" | "previous",
  ) {
    const offset =
      action === "choose"
        ? 0
        : (browsing?.offset ?? 0) +
          (action === "next" ? folderPageSize : -folderPageSize);
    clear();
    const page = await readerFolderPage(link, offset);
    if (!root.isConnected) throw Error(stale);
    browsing = { generation, offset, page };
    renderPage(browsing);
  }

  async function verify(link: ReaderLink) {
    const current = browsing;
    const selection = current?.selection;
    if (!current || !selection || select.value !== selection.id)
      throw Error(stale);
    const page = await readerFolderPage(link, current.offset);
    if (
      !root.isConnected ||
      current !== browsing ||
      select.value !== selection.id ||
      !page.choices.some(
        ({ id, title }) => id === selection.id && title === selection.title,
      )
    )
      throw Error(stale);
    return selection;
  }

  function show(generation: number | undefined) {
    if (generation === undefined || browsing?.generation !== generation)
      clear();
    panel.hidden = !browsing;
    buttons.cancel.hidden = !browsing;
    buttons.save.hidden = !browsing;
    buttons.previous.hidden = !browsing?.offset;
    buttons.next.hidden = !browsing?.page.more;
    select.disabled = !browsing?.page.choices.length;
    buttons.save.disabled = !browsing?.selection;
    return !!browsing;
  }

  return { buttons, select, clear, load, verify, show };
}
