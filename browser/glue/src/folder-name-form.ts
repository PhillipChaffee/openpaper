type Assignment = Readonly<{ id: string; name: string }>;
type Naming = {
  filter: HTMLSelectElement;
  active: () => boolean;
  eligible: (id: string) => boolean;
  blocked: () => boolean;
  valid: (assignment: Assignment) => boolean;
  save: (assignment: Assignment) => Promise<void>;
};

/** Build the folder editor once, beside its associated native selector.
 * @param anchor - Label for the folder filter.
 * @returns Detached controls and a status that stays visible when the form closes.
 */
function controls(anchor: HTMLElement) {
  const form = document.createElement("form");
  form.className = "folder-name-form";
  form.hidden = true;
  const label = document.createElement("label");
  label.textContent = "Folder name";
  const input = document.createElement("input");
  input.id = "article-folder-name";
  input.dir = "auto";
  input.required = true;
  input.autocomplete = "off";
  const note = document.createElement("small");
  note.id = "folder-name-help";
  note.textContent =
    "You can name this folder once. Other devices will see the name when they download.";
  input.setAttribute("aria-describedby", note.id);
  label.append(input);
  const button = document.createElement("button");
  button.type = "submit";
  button.textContent = "Save folder name";
  const status = document.createElement("output");
  status.setAttribute("aria-live", "polite");
  form.append(label, button, note);
  anchor.after(form, status);
  return { form, input, button, status };
}

/** Bind an explicit assignment to the precise folder shown in the selector.
 * @param anchor - Insertion point following the filter.
 * @param naming - Current selection, verification and save operations.
 * @returns Callback used on folder selection, background reads and acknowledgements.
 */
export function folderNameForm(anchor: HTMLElement, naming: Naming) {
  const { filter, eligible, valid, save } = naming;
  const { form, input, button, status } = controls(anchor);
  let selected = "";
  let saving = false;
  const render = () => {
    const id = filter.value;
    const visible = eligible(id);
    const focused = !form.hidden && form.contains(document.activeElement);
    if (selected !== id || !visible) {
      selected = id;
      input.value = "";
      status.textContent = "";
    }
    form.hidden = !visible || naming.blocked();
    input.disabled = button.disabled = form.hidden || saving;
    if (form.hidden && focused) filter.focus();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const id = selected;
    if (
      saving ||
      naming.blocked() ||
      !form.isConnected ||
      filter.value !== id ||
      !eligible(id)
    )
      return;
    const assignment = { id, name: input.value };
    if (!valid(assignment)) {
      status.textContent =
        "Use 1–128 UTF-8 bytes without leading or trailing spaces or control characters.";
      input.focus();
      return;
    }
    const focused = form.contains(document.activeElement);
    saving = true;
    render();
    status.textContent = "Saving folder name…";
    let saved: boolean;
    try {
      await save(assignment);
      saved = true;
    } catch {
      saved = false;
    }
    saving = false;
    render();
    if (!naming.active() || !filter.isConnected || selected !== id) return;
    if (saved) status.textContent = "Folder name saved.";
    else if (!form.hidden)
      status.textContent =
        "Could not confirm the name. Download again or retry the same name.";
    if (focused && document.activeElement === document.body)
      (form.hidden ? filter : input).focus();
  };
  return render;
}
