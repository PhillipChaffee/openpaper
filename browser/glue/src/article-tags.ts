type Entry = Readonly<{
  id: string;
  title: string;
  named: boolean;
  observed: readonly string[];
}>;

/** Each entry's title and observed additions come from the current article's verified view. */
export type TagPanelState = Readonly<{
  entries: readonly Entry[];
  revision?: number;
  editable: boolean;
  busy: boolean;
  message: string;
}>;

/** An explicit request. Removal carries precisely the additions offered to the reader. */
export type TagPanelChoice = Readonly<
  | { kind: "create"; name: string }
  | { kind: "name"; tag: string; name: string }
  | { kind: "add"; tag: string }
  | { kind: "remove"; tag: string; observed: readonly string[] }
>;

type Callbacks = {
  choose: (choice: TagPanelChoice) => Promise<boolean>;
  validName: (name: string) => boolean;
};

const literal = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text: string,
) => {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
};

const option = (value: string, title: string) => {
  const node = literal("option", title);
  node.value = value;
  node.dir = "auto";
  return node;
};

/** Build native controls once so that a poll can leave a focused input and its selection intact.
 * @returns Detached disclosure and its retained children.
 */
function controls() {
  const panel = document.createElement("details");
  panel.className = "article-tags";
  const summary = literal("summary", "Tags");
  const attached = literal("p", "No tags on this article.");
  const list = document.createElement("ul");
  const editor = document.createElement("div");
  editor.className = "article-tag-fields";
  const label = literal("label", "Choose a tag");
  const picker = document.createElement("select");
  label.append(picker);
  const membership = document.createElement("div");
  const naming = document.createElement("div");
  const field = literal("label", "Tag name");
  const input = document.createElement("input");
  input.type = "text";
  input.dir = "auto";
  input.autocomplete = "off";
  field.append(input);
  const names = document.createElement("div");
  const hint = literal("p", "Tag names cannot be changed once saved.");
  naming.append(field, hint, names);
  editor.append(label, membership, naming);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  panel.append(summary, attached, list, editor, status);
  return {
    panel,
    summary,
    attached,
    list,
    editor,
    picker,
    input,
    membership,
    naming,
    names,
    status,
  };
}

const absent = { entries: [], editable: false, busy: false, message: "" };
const invalid =
  "Use 1–128 UTF-8 bytes without leading or trailing spaces or control characters.";
// A replacement node can reset the native click count during one pointer gesture.
const repeatTimeMs = 600;
const repeatDistancePx = 5;
const retry =
  "Tag change could not be confirmed. Check the current tags and try again.";

class TagEditor {
  readonly ui = controls();
  private state: TagPanelState = absent;
  private selection: string | undefined;
  private draftVersion = 0;
  private messageVersion = 0;
  private optionsKey = "";
  private attachedKey = "";
  private actionsKey = "";
  private pending = false;
  private readonly confirmed = new WeakSet<HTMLButtonElement>();
  private feedback = "";
  private lastPointer: MouseEvent | undefined;

  private readonly callbacks: Callbacks;
  constructor(callbacks: Callbacks) {
    this.callbacks = callbacks;
    this.ui.editor.hidden = true;
    this.ui.picker.onchange = () => {
      this.lastPointer = undefined;
      this.render(this.ui.picker.value);
    };
  }

  paint(next: TagPanelState) {
    if (next.message !== this.state.message) {
      this.messageVersion++;
      this.feedback = "";
    }
    if (next.revision !== this.state.revision) {
      this.actionsKey = "";
      this.draftVersion++;
    }
    this.state = next;
    const entries = next.entries;
    const choices = JSON.stringify(entries.map((e) => [e.id, e.title]));
    if (choices !== this.optionsKey) {
      this.optionsKey = choices;
      this.ui.picker.replaceChildren(
        ...entries.map((e) => option(e.id, e.title)),
        option("", "New tag"),
      );
    }
    const attached = entries.filter((e) => e.observed.length);
    const titles = JSON.stringify(attached.map((e) => e.title));
    if (titles !== this.attachedKey) {
      this.attachedKey = titles;
      this.ui.attached.textContent = attached.length
        ? "On this article"
        : "No tags on this article.";
      this.ui.list.hidden = !attached.length;
      this.ui.list.replaceChildren(
        ...attached.map((e) => {
          const item = literal("li", e.title);
          item.dir = "auto";
          return item;
        }),
      );
    }
    this.render(this.selection);
  }

  private render(wanted: string | undefined) {
    const entry =
      wanted === ""
        ? undefined
        : (this.state.entries.find((e) => e.id === wanted) ??
          this.state.entries[0]);
    const id = entry?.id ?? "";
    const { summary, picker, editor, input, naming } = this.ui;
    const readOnly = !this.state.editable;
    const reset = this.selection !== id || (entry?.named && !naming.hidden);
    if (reset) {
      this.draftVersion++;
      input.value = "";
      this.feedback = "";
    }
    if (readOnly && editor.contains(document.activeElement)) summary.focus();
    else if (
      naming.contains(document.activeElement) &&
      (entry?.named || this.selection !== id)
    )
      picker.focus();
    editor.hidden = readOnly;
    naming.hidden = !!entry?.named;
    this.selection = picker.value = id;
    const key = JSON.stringify([id, entry?.named, entry?.observed, readOnly]);
    if (this.actionsKey !== key) {
      this.actionsKey = key;
      this.actions(entry);
    }
    const message = this.feedback || this.state.message;
    if (this.ui.status.textContent !== message)
      this.ui.status.textContent = message;
    this.availability();
  }

  private availability() {
    const disabled = this.pending || this.state.busy;
    for (const button of this.buttons)
      button.setAttribute(
        "aria-disabled",
        String(disabled || this.confirmed.has(button)),
      );
  }

  private buttons: HTMLButtonElement[] = [];

  private actions(entry: Entry | undefined) {
    const { membership, names, picker } = this.ui;
    if (this.buttons.some((b) => b === document.activeElement)) picker.focus();
    membership.replaceChildren();
    names.replaceChildren();
    this.buttons = [];
    if (!this.state.editable) return;
    if (entry) {
      const tag = entry.id;
      const observed = Object.freeze([...entry.observed]);
      const choice: TagPanelChoice = observed.length
        ? { kind: "remove", tag, observed }
        : { kind: "add", tag };
      membership.append(
        this.button(observed.length ? "Remove tag" : "Add tag", () => choice),
      );
    }
    if (!entry?.named) {
      names.append(
        this.button(entry ? "Save tag name" : "Create and add", () => {
          const name = this.ui.input.value;
          return entry
            ? { kind: "name", tag: entry.id, name }
            : { kind: "create", name };
        }),
      );
    }
  }

  private button(title: string, choice: () => TagPanelChoice) {
    const button = literal("button", title);
    button.type = "button";
    button.onclick = async (event?: MouseEvent) => {
      if (
        !button.isConnected ||
        this.ui.panel.hidden ||
        this.confirmed.has(button) ||
        !this.ui.panel.open ||
        !this.state.editable ||
        this.pending ||
        this.state.busy
      )
        return;
      const edit = choice();
      if (!("name" in edit) && this.repeatedPointer(event)) return;
      await this.submit(edit, button);
    };
    this.buttons.push(button);
    return button;
  }

  private repeatedPointer(event?: MouseEvent) {
    const last = this.lastPointer;
    if (
      event?.detail &&
      (event.detail > 1 ||
        (last &&
          last.target !== event.target &&
          event.timeStamp - last.timeStamp <= repeatTimeMs &&
          Math.hypot(
            event.clientX - last.clientX,
            event.clientY - last.clientY,
          ) <= repeatDistancePx))
    )
      return true;
    this.lastPointer = event?.detail ? event : undefined;
    return false;
  }

  private async confirm(choice: TagPanelChoice, button: HTMLButtonElement) {
    this.pending = true;
    this.availability();
    try {
      const confirmed = await this.callbacks.choose(choice);
      if (confirmed && choice.kind !== "create") this.confirmed.add(button);
      return confirmed;
    } catch {
      return false;
    } finally {
      this.pending = false;
      this.availability();
    }
  }

  private async submit(choice: TagPanelChoice, button: HTMLButtonElement) {
    const { input, status, panel, picker } = this.ui;
    if ("name" in choice && !this.callbacks.validName(choice.name)) {
      this.feedback = status.textContent = invalid;
      input.focus();
      return;
    }
    const version = this.draftVersion;
    const messageVersion = this.messageVersion;
    this.feedback = "";
    status.textContent = this.state.message;
    const confirmed = await this.confirm(choice, button);
    if (!panel.isConnected || version !== this.draftVersion) return;
    if (confirmed && "name" in choice && input.value === choice.name)
      input.value = "";
    const fresh = this.messageVersion !== messageVersion && this.state.message;
    if (!confirmed && !fresh) this.feedback = retry;
    status.textContent = this.feedback || this.state.message;
    if (panel.open && document.activeElement === button) {
      if (!confirmed && "name" in choice) input.focus();
      else picker.focus();
    }
  }
}

/** Prepare article footer controls for a controller that owns validation, persistence and refresh.
 * @param callbacks - Validate a literal name and confirm one explicit edit against the live article.
 * @returns A detached disclosure and the only operation that updates displayed memberships.
 */
export function articleTags(callbacks: Callbacks) {
  const editor = new TagEditor(callbacks);
  return {
    panel: editor.ui.panel,
    paint: (state: TagPanelState) => {
      editor.paint(state);
    },
  };
}
