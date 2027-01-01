import { label } from "./reading-controls";

const expanded = "aria-expanded";
/** Handle slash outside editable fields until this library is removed.
 * @param panel - Account-scoped root to observe for removal.
 * @param form - Search form, detached while an article is open.
 * @param open - Reveal the field and focus it.
 */
function bindShortcut(
  panel: HTMLElement,
  form: HTMLFormElement,
  open: () => void,
) {
  const shortcut = (event: KeyboardEvent) => {
    if (
      !form.isConnected ||
      event.defaultPrevented ||
      event.key !== "/" ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        target.closest("input,textarea,select,dialog"))
    )
      return;
    event.preventDefault();
    open();
  };
  document.addEventListener("keydown", shortcut);
  const observer = new MutationObserver(() => {
    if (panel.isConnected) return;
    observer.disconnect();
    document.removeEventListener("keydown", shortcut);
  });
  observer.observe(document.body, { subtree: true, childList: true });
}

/** Reveal compact search on demand and return focus after cancellation.
 * @param panel - Library selection whose removal ends shortcut handling.
 * @param controls - Retained search form and its existing clear action.
 * @param controls.form - Accessible search form shared by both layouts.
 * @param controls.input - Native input for the active query.
 * @param controls.clear - Existing reset control which reapplies the list.
 * @param notes - Private search surface that owns the shortcut while visible.
 * @returns Search trigger for the compact toolbar.
 */
export function folioSearch(
  panel: HTMLElement,
  controls: {
    form: HTMLFormElement;
    input: HTMLInputElement;
    clear: HTMLButtonElement;
  },
  notes: HTMLElement,
) {
  const { form, input, clear } = controls;
  const trigger = label("button", "Search library");
  trigger.type = "button";
  trigger.className = "folio-search-toggle";
  form.id = "folio-library-search";
  clear.className = "folio-search-clear";
  trigger.setAttribute("aria-controls", form.id);
  trigger.setAttribute(expanded, "false");
  input.placeholder = "Search library";
  const cancel = label("button", "Cancel search");
  cancel.type = "button";
  cancel.className = "folio-search-cancel";
  const open = () => {
    form.classList.add("folio-search-open");
    trigger.setAttribute(expanded, "true");
    input.focus();
  };
  const close = () => {
    clear.click();
    form.classList.remove("folio-search-open");
    trigger.setAttribute(expanded, "false");
    (trigger.getClientRects().length ? trigger : input).focus();
  };
  trigger.onclick = open;
  cancel.onclick = close;
  form.append(cancel);
  form.onkeydown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };
  bindShortcut(panel, form, () => {
    if (notes.hidden) open();
    else notes.querySelector("input")?.focus();
  });
  return trigger;
}
