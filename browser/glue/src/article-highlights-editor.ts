import { label } from "./reading-controls";
import {
  sameHighlight,
  type Highlight,
  type HighlightAction,
} from "./article-highlight-store";
import type { Passage } from "./article-highlights-state";

/** A fresh draft has no value until its first input event. An empty string records an intentional edit. */
export type Draft =
  | { kind: "fresh"; original: Passage & { id: string }; value?: string }
  | { kind: "note" | "remove"; original: Highlight; value: string };
const cancelLabel = "Cancel";
const exportHint = "Exports include only saved notes.";
const revisionConflict =
  "This highlight changed in another opening. Refresh highlights and review the latest note before continuing.";

/** Create an ordinary local action with no form submission.
 * @param name - Accessible and visible action label.
 * @param run - Callback which can safely handle a deliberate click.
 * @returns Detached native button.
 */
export function button(name: string, run: () => void) {
  const control = label("button", name);
  control.type = "button";
  control.addEventListener("click", run);
  return control;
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
export function noteEditor(
  draft: Draft,
  row: Highlight | undefined,
  actions: EditorActions,
) {
  const editor = label("div", "");
  editor.className = "article-highlight-editor";
  const title = label("label", "Note");
  const input = document.createElement("textarea");
  input.dir = "auto";
  input.value = draft.value ?? "";
  input.addEventListener("input", () => {
    draft.value = input.value;
    guidance.textContent = exportHint;
  });
  title.append(input);
  const { original } = draft;
  const matches =
    draft.kind === "fresh" ? !row : sameHighlight(draft.original, row);
  const save = button("Save note", () => {
    if (!matches) return;
    const note = input.value;
    if (draft.kind === "fresh") {
      const { id, start, end } = original;
      actions.submit({ op: "add", id, start, end, note });
    } else {
      actions.submit({ op: "edit", original: draft.original, note });
    }
  });
  save.disabled = !matches;
  if (row && !matches) editor.append(label("p", revisionConflict));
  const cancel = button(cancelLabel, actions.cancel);
  const guidance = label("p", exportHint);
  editor.append(title, guidance, save, cancel);
  return {
    editor,
    guidance,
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
 * @param draft - Original saved row explicitly chosen for removal.
 * @param row - Latest checked highlight, if it still exists.
 * @param actions - Deliberate confirmation and cancel handlers.
 * @returns Confirmation group and native confirmation focus target.
 */
export function removalEditor(
  draft: Exclude<Draft, { kind: "fresh" }>,
  row: Highlight | undefined,
  actions: EditorActions,
) {
  const editor = label("div", "");
  editor.className = "article-highlight-editor";
  const { original } = draft;
  const matches = sameHighlight(original, row);
  const confirm = button("Confirm removal", () => {
    if (matches) actions.submit({ op: "remove", original });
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
