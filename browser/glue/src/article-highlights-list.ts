import { label } from "./reading-controls";
import type { Highlight, HighlightAction } from "./article-highlight-store";
import {
  button,
  noteEditor,
  removalEditor,
  type Draft,
} from "./article-highlights-editor";
import { samePassage, type Passage } from "./article-highlights-state";
import { HighlightFocus, reveal } from "./article-highlights-focus";

type Actions = {
  jump: (row: Highlight) => void;
  change: (
    action: HighlightAction,
  ) => Promise<Highlight[] | string | undefined>;
  refresh: () => Promise<void>;
  active: () => boolean;
};
const openedNote = "Note editor opened in Highlights and notes.";
const finishDraft = "Finish or cancel the open draft in Highlights and notes.";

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
    openNote: view.openNote,
    draftResponse: view.draftResponse,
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
  private view:
    ReturnType<typeof noteEditor | typeof removalEditor> | undefined;

  private readonly controls: ReturnType<typeof listControls>;
  private readonly actions: Actions;

  constructor(controls: ReturnType<typeof listControls>, actions: Actions) {
    this.controls = controls;
    this.actions = actions;
  }

  private focusReturn({ original, kind }: Draft) {
    reveal(
      this.targets.get(original.id)?.[kind === "fresh" ? "note" : kind] ??
        this.controls.summary,
    );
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
    if (this.pending || !draft || !this.actions.active()) return;
    this.pending = true;
    const owner = this.focus.claimEditor(draft.original.id);
    this.pendingFocus = owner;
    if (this.view?.input) this.view.input.readOnly = true;
    const result = await this.actions.change(action);
    const returnFocus = owner?.owns();
    owner?.release();
    this.pendingFocus = undefined;
    this.pending = false;
    if (!this.actions.active()) return;
    if (!Array.isArray(result)) {
      if (result && this.view?.input) this.view.guidance.textContent = result;
      if (this.view?.input) this.view.input.readOnly = false;
      if (returnFocus) reveal(this.view?.target);
      return;
    }
    this.draft = undefined;
    this.update(result);
    if (returnFocus) this.focusReturn(draft);
  };

  private open(row: Highlight, kind: "note" | "remove") {
    if (this.draft || !this.actions.active()) return;
    this.draft = { original: row, value: row.note, kind };
    this.render();
    reveal(this.view?.target);
  }

  draftResponse = (passage: Passage, kind: "highlight" | "note") => {
    const draft = this.draft;
    if (!draft) return "";
    const same = samePassage(draft.original, passage);
    if (kind === "highlight")
      return draft.kind === "fresh" && same ? finishDraft : "";
    if (!same || draft.kind === "remove" || this.pending) return finishDraft;
    this.controls.panel.open = true;
    reveal(this.view?.target);
    return openedNote;
  };

  openNote = (passage: Passage) => {
    const response = this.draftResponse(passage, "note");
    if (response) return response;
    this.controls.panel.open = true;
    const existing = this.byPassage(passage, this.rows);
    if (existing) this.open(existing, "note");
    else {
      const original = { ...passage, id: "annotation:" + crypto.randomUUID() };
      this.draft = { kind: "fresh", original };
      this.render();
      reveal(this.view?.target);
    }
    return openedNote;
  };

  private byPassage(passage: Passage, rows: Highlight[]) {
    return rows.find((row) => samePassage(row, passage));
  }

  private editor(row: Highlight | undefined) {
    const draft = this.draft;
    if (!draft) throw Error("No highlight editor");
    const handlers = {
      submit: (action: HighlightAction) => {
        if (this.view === view) void this.submit(action);
      },
      cancel: () => {
        if (this.view === view) this.cancel();
      },
    };
    const view =
      draft.kind === "remove"
        ? removalEditor(draft, row, handlers)
        : noteEditor(draft, row, handlers);
    this.view = view;
    for (const [role, control] of Object.entries(view.controls))
      this.focus.track(draft.original.id, role, control);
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
    if (this.draft?.original.id === row.id) node.append(this.editor(row));
    return node;
  };
  private render(focused = this.focus.remember()) {
    const { list, orphan } = this.controls;
    this.focus.clear();
    this.targets.clear();
    this.view = undefined;
    list.replaceChildren(...this.rows.map(this.item));
    orphan.replaceChildren();
    if (this.draft && !this.targets.has(this.draft.original.id)) {
      if (this.draft.kind === "fresh") {
        const passage = this.draft.original;
        orphan.append(
          label("blockquote", passage.quote, "auto"),
          this.editor(this.byPassage(passage, this.rows)),
        );
      } else {
        orphan.append(
          label(
            "p",
            "This highlight was removed. You can copy your draft or cancel.",
          ),
          this.editor(undefined),
        );
      }
    }
    this.focus.restore(focused);
  }

  update = (latest: Highlight[], focused = this.focus.remember()) => {
    this.rows = latest;
    this.controls.count.textContent = latest.length
      ? `${String(latest.length)} ${latest.length === 1 ? "highlight" : "highlights"}`
      : "No highlights yet.";
    this.render(focused);
  };

  prepareRefresh = () => {
    const chosen = this.draft;
    return (latest: Highlight[]) => {
      let focused = this.focus.remember();
      if (chosen && this.draft === chosen) {
        const current =
          chosen.kind === "fresh"
            ? this.byPassage(chosen.original, latest)
            : latest.find((row) => row.id === chosen.original.id);
        if (current) {
          if (chosen.kind === "fresh" && focused?.id === chosen.original.id)
            focused = { ...focused, id: current.id };
          this.draft = {
            kind: chosen.kind === "fresh" ? "note" : chosen.kind,
            original: current,
            value: chosen.value ?? current.note,
          };
        }
      }
      this.update(latest, focused);
    };
  };

  stop = () => {
    this.pendingFocus?.release();
    this.focus.clear();
    this.draft = undefined;
    this.view = undefined;
    this.rows = [];
    this.targets.clear();
    this.controls.list.replaceChildren();
    this.controls.orphan.replaceChildren();
    this.controls.panel.replaceChildren();
    this.controls.panel.hidden = true;
  };
}
