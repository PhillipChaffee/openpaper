import type {
  Passage,
  SavePassage,
  SummaryRow,
} from "./article-summary-passages";

type Actions = {
  opening: () => number | undefined;
  jump: (passage: Passage) => void;
  save?: SavePassage | undefined;
  status: HTMLElement;
};
const markName = "openpaper-summary";
const markPriority = -2;
let quoteId = 0;

/** Make a keyboard-operable action that cannot submit an enclosing form.
 * @param name - Visible action label.
 * @param click - Intent attached to this button.
 * @returns A detached control.
 */
export function summaryButton(name: string, click: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = name;
  button.onclick = click;
  return button;
}

/** Scope both edit actions to one original passage and one outstanding save.
 * @param passage - Exact article offsets and original text.
 * @param actions - Optional editor, ownership check and live feedback.
 * @returns Controls for explicitly saving this sentence, if supported.
 */
function saveButtons(passage: Passage, actions: Actions) {
  const save = actions.save;
  if (!save) return [];
  let pending = false;
  const buttons = (["highlight", "note"] as const).map((action) => {
    const button = summaryButton(
      action === "highlight" ? "Highlight" : "Add note",
      () => {
        const opening = actions.opening();
        if (pending || opening === undefined || !button.isConnected) return;
        pending = true;
        for (const control of buttons)
          control.setAttribute("aria-disabled", "true");
        actions.status.textContent = "";
        void submit(opening);
      },
    );
    const submit = async (opening: number) => {
      try {
        const message = await save(passage, action);
        if (actions.opening() === opening && button.isConnected)
          actions.status.textContent = message;
      } catch {
        if (actions.opening() === opening && button.isConnected)
          actions.status.textContent = "This change could not be saved.";
      } finally {
        pending = false;
        for (const control of buttons) control.removeAttribute("aria-disabled");
      }
    };
    return button;
  });
  return buttons;
}

/** Render each original sentence once, with its actions described by that text.
 * @param rows - Overview first, followed by supporting sentences.
 * @param actions - Live article and save operations for this opening.
 * @returns A single ordered list in rank order.
 */
export function summaryRows(rows: SummaryRow[], actions: Actions) {
  const list = document.createElement("ol");
  for (const { passage } of rows) {
    const item = document.createElement("li");
    const quote = document.createElement("blockquote");
    quote.id = "article-summary-quote-" + String(++quoteId);
    quote.dir = "auto";
    quote.textContent = passage.quote;
    const controls = document.createElement("div");
    const jump = summaryButton("Jump to sentence", () => {
      if (jump.isConnected && actions.opening() !== undefined)
        actions.jump(passage);
    });
    const buttons = [jump, ...saveButtons(passage, actions)];
    for (const button of buttons)
      button.setAttribute("aria-describedby", quote.id);
    controls.append(...buttons);
    item.append(quote, controls);
    list.append(item);
  }
  return list;
}

/** Paint optional summary marks below saved highlights and Find matches.
 * @param rows - The live original ranges for this article.
 * @param active - Whether the owning disclosure can accept input.
 * @returns An optional toggle and cleanup limited to its own registration.
 */
export function summaryMarks(rows: SummaryRow[], active: () => boolean) {
  if (
    typeof Highlight === "undefined" ||
    typeof CSS === "undefined" ||
    !("highlights" in CSS)
  )
    return undefined;
  let mark: Highlight | undefined;
  const registry = CSS.highlights;
  const clear = () => {
    if (mark && registry.get(markName) === mark) registry.delete(markName);
    mark = undefined;
  };
  const button = summaryButton("Show in article", () => {
    if (!active()) return;
    try {
      if (mark) clear();
      else {
        mark = new Highlight(...rows.map((row) => row.range));
        mark.priority = markPriority;
        registry.set(markName, mark);
      }
      button.setAttribute("aria-pressed", String(!!mark));
    } catch {
      button.hidden = true;
    }
  });
  button.setAttribute("aria-pressed", "false");
  return { button, clear };
}
