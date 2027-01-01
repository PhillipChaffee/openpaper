import {
  isCaptureFolderId,
  isCaptureFolderTitle,
} from "./connected-capture-filing";
import { readerFolderPage, type ReaderLink } from "./extension-reader-link";
import { folderPageSize } from "./linked-folder-protocol";

export type FolderChoice = { id: `folder:${string}`; title: string };
type Page = Awaited<ReturnType<typeof readerFolderPage>>;
type Revision = { generation: number; queueGeneration: number };
type Browsing = {
  revision: Revision;
  offset: number;
  page: Page;
  selection?: FolderChoice;
};
const emptyFirstPage =
  "No folders here yet. In the linked reader, choose Download articles, then try again.";
const emptyLaterPage = "No folders on this page.";
const choose = "Choose a folder";
const stale = "The folder changed. Choose it again before saving.";

/** Local, transient controls for reviewing one page of reader folder choices. */
export class FolderPicker {
  readonly select: HTMLSelectElement;
  readonly buttons;
  private readonly panel: HTMLElement;
  private readonly label: HTMLElement;
  private browsing: Browsing | undefined;

  private readonly root: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    const get = (suffix: string) =>
      root.querySelector("#reader-folder" + suffix) as HTMLElement;
    this.select = get("") as HTMLSelectElement;
    this.panel = get("-picker");
    this.label = get("-selection");
    const button = (suffix: string) => get(suffix) as HTMLButtonElement;
    this.buttons = {
      previous: button("-previous"),
      next: button("-next"),
      save: button("-save"),
      cancel: button("-cancel"),
    };
  }
  clear() {
    this.browsing = undefined;
    this.select.onchange = null;
    this.panel.hidden = true;
    this.label.textContent = "";
    this.select.replaceChildren();
  }

  private renderPage(current: Browsing) {
    this.select.replaceChildren();
    for (const item of [{ id: "", title: choose }, ...current.page.choices]) {
      const option = this.select.ownerDocument.createElement("option");
      option.textContent = item.title;
      option.value = item.id;
      this.select.add(option);
    }
    this.select.value = "";
    const emptyMessage = current.offset === 0 ? emptyFirstPage : emptyLaterPage;
    this.label.textContent = current.page.choices.length ? "" : emptyMessage;
    this.select.onchange = () => {
      if (
        this.select.disabled ||
        current !== this.browsing ||
        !this.root.isConnected
      )
        return;
      const item = current.page.choices.find(
        ({ id }) => id === this.select.value,
      );
      if (
        item &&
        isCaptureFolderId(item.id) &&
        isCaptureFolderTitle(item.title)
      ) {
        current.selection = { id: item.id, title: item.title };
      } else delete current.selection;
      this.label.textContent = current.selection?.title ?? "";
      this.buttons.save.disabled = !current.selection;
    };
  }

  async load(
    link: ReaderLink,
    revision: Revision,
    action: "choose" | "next" | "previous",
  ) {
    const offset =
      action === "choose"
        ? 0
        : (this.browsing?.offset ?? 0) +
          (action === "next" ? folderPageSize : -folderPageSize);
    this.clear();
    const page = await readerFolderPage(link, offset);
    if (!this.root.isConnected) throw Error(stale);
    this.browsing = { revision, offset, page };
    this.renderPage(this.browsing);
  }

  private requireDisplayed(selection: FolderChoice) {
    if (
      this.panel.hidden ||
      !this.root.isConnected ||
      !this.select.isConnected ||
      this.browsing?.selection !== selection ||
      this.select.value !== selection.id ||
      this.label.textContent !== selection.title
    )
      throw Error(stale);
  }

  async verify(link: ReaderLink) {
    const current = this.browsing;
    const selection = current?.selection;
    if (!current || !selection) throw Error(stale);
    this.requireDisplayed(selection);
    const page = await readerFolderPage(link, current.offset);
    if (
      !page.choices.some(
        ({ id, title }) => id === selection.id && title === selection.title,
      )
    )
      throw Error(stale);
    return {
      selection,
      check: () => {
        this.requireDisplayed(selection);
      },
    };
  }

  focus() {
    (this.select.disabled ? this.buttons.cancel : this.select).focus();
  }

  show(revision: Revision | undefined) {
    if (
      !revision ||
      this.browsing?.revision.generation !== revision.generation ||
      this.browsing.revision.queueGeneration !== revision.queueGeneration
    )
      this.clear();
    this.panel.hidden = !this.browsing;
    this.buttons.cancel.hidden = !this.browsing;
    this.buttons.save.hidden = !this.browsing;
    this.buttons.previous.hidden = !this.browsing?.offset;
    this.buttons.next.hidden = !this.browsing?.page.more;
    this.select.disabled = !this.browsing?.page.choices.length;
    this.buttons.save.disabled = !this.browsing?.selection;
    return !!this.browsing;
  }
}
