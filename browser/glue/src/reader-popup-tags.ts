import { captureTagSelection } from "./connected-capture-tags";
import { readerTagPage, type ReaderLink } from "./extension-reader-link";
import { folderPageSize } from "./linked-folder-protocol";

type Page = Awaited<ReturnType<typeof readerTagPage>>;
type Choice = Page["choices"][number];
type Revision = { generation: number; queueGeneration: number };
type Pick = { choice: Choice; offset: number };
const maxSelected = 64;
const rowParts = 2;
const stale = "The tag choices changed. Choose tags again before saving.";
const empty =
  "No tags here yet. In the linked reader, choose Download articles, then try again.";

/** Own the native rows and transient selection for one explicitly opened picker. */
export class TagPicker {
  private readonly root: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly list: HTMLElement;
  private readonly count: HTMLElement;
  readonly buttons;
  private readonly selected = new Map<string, Pick>();
  private rows: ReturnType<TagPicker["makeRow"]>[] = [];
  private revision: Revision | undefined;
  private offset = 0;
  private more = false;
  private locked = false;

  constructor(root: HTMLElement) {
    this.root = root;
    const get = (id: string) =>
      root.querySelector("#reader-" + id) as HTMLElement;
    const button = (id: string) => get(id) as HTMLButtonElement;
    this.panel = get("tag-picker");
    this.list = get("tags");
    this.count = get("tag-count");
    this.buttons = {
      tagChoose: button("choose-tags"),
      tagPrevious: button("tag-previous"),
      tagNext: button("tag-next"),
      tagSave: button("tag-save"),
      tagCancel: button("tag-cancel"),
    };
  }
  clear() {
    this.revision = undefined;
    this.selected.clear();
    this.rows = [];
    this.more = false;
    this.offset = 0;
    this.panel.hidden = true;
    this.list.replaceChildren();
    this.count.textContent = "";
  }
  lock() {
    this.locked = true;
    for (const { input } of this.rows) input.disabled = true;
  }
  private revealFocusedRow(label: HTMLLabelElement, input: HTMLInputElement) {
    if (!input.matches(":focus-visible") || label.matches(":active")) return;
    const viewport = this.list.getBoundingClientRect();
    const row = label.getBoundingClientRect();
    let { top, bottom } = row;
    if (row.height > viewport.height) {
      // Oversized labels remain scrollable around their centered checkbox.
      const box = input.getBoundingClientRect();
      const padding = Number.parseFloat(
        getComputedStyle(this.list).scrollPaddingTop,
      );
      top = box.top - padding;
      bottom = box.bottom + padding;
    }
    if (bottom > viewport.bottom)
      this.list.scrollTop += bottom - viewport.bottom;
    else if (top < viewport.top) this.list.scrollTop += top - viewport.top;
  }
  private makeRow(choice: Choice) {
    const doc = this.list.ownerDocument;
    const label = doc.createElement("label");
    const input = doc.createElement("input");
    const title = doc.createElement("span");
    title.textContent = choice.title;
    title.dir = "auto";
    input.type = "checkbox";
    input.value = choice.id;
    input.checked = this.selected.has(choice.id);
    label.append(input, title);
    input.onfocus = () => {
      this.revealFocusedRow(label, input);
    };
    input.onchange = () => {
      if (
        this.locked ||
        input.disabled ||
        !this.rows.some((r) => r.input === input)
      )
        return;
      if (input.checked && this.selected.size < maxSelected)
        this.selected.set(choice.id, { choice, offset: this.offset });
      else if (!input.checked) this.selected.delete(choice.id);
      input.checked = this.selected.has(choice.id);
      this.updateSelection();
    };
    return { choice, label, input, title };
  }

  private updateSelection() {
    const size = this.selected.size;
    const limit = size === maxSelected;
    for (const { input } of this.rows) input.disabled = limit && !input.checked;
    this.buttons.tagSave.disabled = !size;
    this.count.textContent = this.feedback();
  }

  private feedback() {
    const size = this.selected.size;
    let feedback = String(size) + " selected.";
    if (size === maxSelected)
      feedback += " Up to 64 tags. Uncheck one to choose another.";
    if (!this.rows.length)
      feedback += " " + (this.offset ? "No tags on this page." : empty);
    return feedback;
  }

  private requireDisplayed() {
    if (
      this.panel.hidden ||
      this.list.hidden ||
      this.count.hidden ||
      this.count.textContent !== this.feedback() ||
      this.root.querySelector("#reader-tag-count") !== this.count ||
      !this.root.isConnected ||
      this.root.querySelector("#reader-tag-picker") !== this.panel ||
      this.root.querySelector("#reader-tags") !== this.list ||
      this.root.querySelector("#reader-tag-save") !== this.buttons.tagSave ||
      this.list.children.length !== this.rows.length
    )
      throw Error(stale);
    for (const [i, { choice, label, input, title }] of this.rows.entries()) {
      if (
        this.list.children[i] !== label ||
        label.hidden ||
        title.hidden ||
        input.hidden ||
        label.children.length !== rowParts ||
        label.children[0] !== input ||
        label.children[1] !== title ||
        input.type !== "checkbox" ||
        input.value !== choice.id ||
        title.textContent !== choice.title ||
        input.checked !== this.selected.has(choice.id)
      )
        throw Error(stale);
    }
  }

  private requirePage(picks: Iterable<Pick>, offset: number, page: Page) {
    for (const pick of picks) {
      const match = page.choices.find(({ id }) => id === pick.choice.id);
      if (pick.offset === offset ? match?.title !== pick.choice.title : !!match)
        throw Error(stale);
    }
  }

  async load(
    link: ReaderLink,
    revision: Revision,
    action: "tagChoose" | "tagNext" | "tagPrevious",
  ) {
    const opening = action === "tagChoose";
    if (opening) this.clear();
    else this.requireDisplayed();
    const offset = opening
      ? 0
      : this.offset + (action === "tagNext" ? folderPageSize : -folderPageSize);
    const page = await readerTagPage(link, offset);
    if (!opening) this.requireDisplayed();
    if (!this.root.isConnected) throw Error(stale);
    this.requirePage(this.selected.values(), offset, page);
    this.revision = revision;
    this.offset = offset;
    this.more = page.more;
    this.rows = page.choices.map(({ id, title }) =>
      this.makeRow({ id, title }),
    );
    this.list.replaceChildren(...this.rows.map((row) => row.label));
  }

  async verify(link: ReaderLink) {
    this.requireDisplayed();
    const picks = [...this.selected.values()];
    const selection = captureTagSelection(picks.map((p) => p.choice));
    for (const offset of new Set(picks.map((p) => p.offset))) {
      const page = await readerTagPage(link, offset);
      this.requirePage(picks, offset, page);
    }
    return {
      selection,
      check: () => {
        this.requireDisplayed();
      },
    };
  }

  focus() {
    (
      this.rows.find((r) => !r.input.disabled)?.input ?? this.buttons.tagCancel
    ).focus();
  }

  show(revision: Revision | undefined) {
    if (
      !revision ||
      this.revision?.generation !== revision.generation ||
      this.revision.queueGeneration !== revision.queueGeneration
    )
      this.clear();
    const picking = !!this.revision;
    this.locked = false;
    this.panel.hidden = !picking;
    this.buttons.tagCancel.hidden = !picking;
    this.buttons.tagSave.hidden = !picking;
    this.buttons.tagPrevious.hidden = !this.offset;
    this.buttons.tagNext.hidden = !this.more;
    if (picking) this.updateSelection();
    return picking;
  }
}
