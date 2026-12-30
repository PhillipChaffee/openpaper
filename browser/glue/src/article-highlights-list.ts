import { label } from "./reading-controls";
import type { Highlight, HighlightAction } from "./article-highlight-store";
import { HighlightFocus } from "./article-highlights-focus";

type Draft = {
  kind: "note" | "remove";
  id: string;
  revision: number;
  value: string;
};
type Actions = {
  jump: (row: Highlight) => void;
  change: (action: HighlightAction) => Promise<Highlight[] | undefined>;
  refresh: () => Promise<void>;
  active: () => boolean;
};
const cancelLabel = "Cancel";
const revisionConflict =
  "This highlight changed in another opening. Refresh highlights and review the latest note before continuing.";

/** Create an ordinary local action with no form submission.
 * @param name - Accessible and visible action label.
 * @param run - Callback which can safely handle a deliberate click.
 * @returns Detached native button.
 */
function button(name: string, run: () => void) {
  const control = label("button", name);
  control.type = "button";
  control.addEventListener("click", run);
  return control;
}

/** Prepare the stable, independently expandable local list.
 * @param host - Reader panel that owns the current article.
 * @param refresh - Explicit checked re-read of local saved state.
 * @returns Disclosure and live status area with stable focus targets.
 */
function listControls(host: HTMLElement, refresh: () => void) {
  const panel = document.createElement("details");
  panel.className = "article-highlights";
  const summary = label("summary", "Highlights and notes");
  const guidance = label(
    "p",
    "Saved on this device in this library. Select text in the article to highlight it.",
  );
  const status = label("p", "Loading highlights…");
  status.className = "article-highlights-status";
  status.setAttribute("role", "status");
  const count = label("p", "");
  count.className = "article-highlights-count";
  const list = document.createElement("ol");
  const orphan = label("div", "");
  panel.append(
    summary,
    guidance,
    button("Refresh highlights", refresh),
    status,
    count,
    list,
    orphan,
  );
  host.append(panel);
  return { panel, summary, status, count, list, orphan };
}

/** Show a saved note and its exact source excerpt as independent literal text.
 * @param row - Checked annotation from the local image.
 * @returns A semantically ordered list item before its actions.
 */
function itemText(row: Highlight) {
  const item = document.createElement("li");
  const quote = label("blockquote", row.quote, "auto");
  item.append(quote);
  if (row.note) {
    const note = label("p", row.note, "auto");
    note.className = "article-highlight-note";
    item.append(note);
  }
  return item;
}

type EditorActions = {
  submit: (action: HighlightAction) => void;
  cancel: () => void;
};

/** Keep the current draft separate from the saved note even after a refresh.
 * @param draft - Unsaved editor value, retained on every failure.
 * @param row - Latest checked highlight, absent if removed concurrently.
 * @param actions - Deliberate submit and cancel handlers.
 * @returns Editor contents and its initial keyboard target.
 */
function noteEditor(
  draft: Draft,
  row: Highlight | undefined,
  actions: EditorActions,
) {
  const editor = label("div", "");
  editor.className = "article-highlight-editor";
  const title = label("label", "Note");
  const input = document.createElement("textarea");
  input.dir = "auto";
  input.value = draft.value;
  input.addEventListener("input", () => {
    draft.value = input.value;
  });
  title.append(input);
  const revision = draft.revision;
  const matches = row?.revision === revision;
  const save = button("Save note", () => {
    if (row && matches)
      actions.submit({
        op: "edit",
        id: row.id,
        revision,
        note: input.value,
      });
  });
  save.disabled = !matches;
  if (row && !matches) editor.append(label("p", revisionConflict));
  const cancel = button(cancelLabel, actions.cancel);
  const guidance = label("p", "Exports include only saved notes.");
  editor.append(title, guidance, save, cancel);
  return {
    editor,
    target: input,
    input,
    controls: {
      "editor-input": input,
      "editor-save": save,
      "editor-cancel": cancel,
    },
  };
}

/** Ask for a second explicit action before removing a saved excerpt and note.
 * @param draft - Original revision explicitly chosen for removal.
 * @param row - Latest checked highlight, if it still exists.
 * @param actions - Deliberate confirmation and cancel handlers.
 * @returns Confirmation group and native confirmation focus target.
 */
function removalEditor(
  draft: Draft,
  row: Highlight | undefined,
  actions: EditorActions,
) {
  const editor = label("div", "");
  editor.className = "article-highlight-editor";
  const revision = draft.revision;
  const matches = row?.revision === revision;
  const confirm = button("Confirm removal", () => {
    if (row && matches) actions.submit({ op: "remove", id: row.id, revision });
  });
  confirm.disabled = !matches;
  if (row && !matches) editor.append(label("p", revisionConflict));
  const cancel = button(cancelLabel, actions.cancel);
  editor.append(
    label("p", "Remove this highlight and its note?"),
    confirm,
    cancel,
  );
  return {
    editor,
    target: matches ? confirm : cancel,
    input: undefined,
    controls: { "editor-confirm": confirm, "editor-cancel": cancel },
  };
}

/** Manage one list and one explicit edit for the lifetime of an opening.
 * @param host - Reader panel containing the disclosure.
 * @param actions - Scoped checked reads, mutations and scalar navigation.
 * @returns Stable status region, checked list renderer and retirement callback.
 */
export function articleHighlightsList(host: HTMLElement, actions: Actions) {
  const controls = listControls(host, () => {
    void actions.refresh();
  });
  const view = new HighlightList(controls, actions);
  return {
    panel: controls.panel,
    status: controls.status,
    update: view.update,
    prepareRefresh: view.prepareRefresh,
    stop: view.stop,
  };
}

/** Keep one editor and preserve its literal draft independently of saved state. */
class HighlightList {
  private rows: Highlight[] = [];
  private draft: Draft | undefined;
  private pending = false;
  private readonly focus = new HighlightFocus();
  private pendingFocus: ReturnType<HighlightFocus["claimEditor"]>;
  private readonly targets = new Map<
    string,
    { note: HTMLButtonElement; remove: HTMLButtonElement }
  >();
  private draftTarget: HTMLTextAreaElement | HTMLButtonElement | undefined;
  private draftInput: HTMLTextAreaElement | undefined;

  private readonly controls: ReturnType<typeof listControls>;
  private readonly actions: Actions;

  constructor(controls: ReturnType<typeof listControls>, actions: Actions) {
    this.controls = controls;
    this.actions = actions;
  }

  private focusReturn(draft: Draft) {
    (this.targets.get(draft.id)?.[draft.kind] ?? this.controls.summary).focus({
      preventScroll: true,
    });
  }

  private cancel = () => {
    if (!this.draft || this.pending || !this.actions.active()) return;
    const draft = this.draft;
    this.draft = undefined;
    this.render();
    this.focusReturn(draft);
  };

  private submit = async (action: HighlightAction) => {
    const draft = this.draft;
    if (this.pending || !draft) return;
    this.pending = true;
    const owner = (this.pendingFocus = this.focus.claimEditor(draft.id));
    if (this.draftInput) this.draftInput.readOnly = true;
    const result = await this.actions.change(action);
    const returnFocus = owner?.owns();
    owner?.release();
    this.pendingFocus = undefined;
    this.pending = false;
    if (!this.actions.active()) return;
    if (!result) {
      if (this.draftInput) this.draftInput.readOnly = false;
      if (returnFocus) this.draftTarget?.focus({ preventScroll: true });
      return;
    }
    this.draft = undefined;
    this.update(result);
    if (returnFocus) this.focusReturn(draft);
  };

  private open(row: Highlight, kind: Draft["kind"]) {
    if (this.draft || !this.actions.active()) return;
    this.draft = { id: row.id, revision: row.revision, value: row.note, kind };
    this.render();
    this.draftTarget?.focus({ preventScroll: true });
  }

  private editor(row: Highlight | undefined) {
    const draft = this.draft;
    if (!draft) throw Error("No highlight editor");
    const revision = draft.revision;
    const handlers = {
      submit: (action: HighlightAction) => {
        if (this.draft === draft && revision === draft.revision)
          void this.submit(action);
      },
      cancel: () => {
        if (this.draft === draft) this.cancel();
      },
    };
    const view =
      draft.kind === "note"
        ? noteEditor(draft, row, handlers)
        : removalEditor(draft, row, handlers);
    this.draftTarget = view.target;
    this.draftInput = view.input;
    for (const [role, control] of Object.entries(view.controls))
      this.focus.track(draft.id, role, control);
    return view.editor;
  }

  private item = (row: Highlight) => {
    const node = itemText(row);
    const jump = button("Jump to passage", () => {
      if (this.actions.active()) this.actions.jump(row);
    });
    const note = button(row.note ? "Edit note" : "Add note", () => {
      this.open(row, "note");
    });
    const remove = button("Remove highlight", () => {
      this.open(row, "remove");
    });
    note.disabled = remove.disabled = !!this.draft;
    this.targets.set(row.id, { note, remove });
    this.focus.track(row.id, "jump", jump);
    this.focus.track(row.id, "note", note);
    this.focus.track(row.id, "remove", remove);
    const group = label("div", "");
    group.className = "article-highlight-actions";
    group.append(jump, note, remove);
    node.append(group);
    if (this.draft?.id === row.id) node.append(this.editor(row));
    return node;
  };
  private render() {
    const { list, orphan } = this.controls;
    const focused = this.focus.remember();
    this.focus.clear();
    this.targets.clear();
    this.draftTarget = this.draftInput = undefined;
    list.replaceChildren(...this.rows.map(this.item));
    orphan.replaceChildren();
    if (this.draft && !this.targets.has(this.draft.id)) {
      orphan.append(
        label(
          "p",
          "This highlight was removed. You can copy your draft or cancel.",
        ),
        this.editor(undefined),
      );
    }
    this.focus.restore(focused);
  }

  update = (latest: Highlight[]) => {
    this.rows = latest;
    this.controls.count.textContent = latest.length
      ? `${String(latest.length)} ${latest.length === 1 ? "highlight" : "highlights"}`
      : "No highlights yet.";
    this.render();
  };

  prepareRefresh = () => {
    const chosen = this.draft;
    return (latest: Highlight[]) => {
      const current = chosen && latest.find((row) => row.id === chosen.id);
      if (chosen && this.draft === chosen && current)
        chosen.revision = current.revision;
      this.update(latest);
    };
  };

  stop = () => {
    this.pendingFocus?.release();
    this.focus.clear();
    this.draft = undefined;
    this.draftTarget = this.draftInput = undefined;
    this.rows = [];
    this.targets.clear();
    this.controls.list.replaceChildren();
    this.controls.orphan.replaceChildren();
    this.controls.panel.replaceChildren();
    this.controls.panel.hidden = true;
  };
}
