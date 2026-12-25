import { titleOrder } from "./resources";

/**
 * Provide a native keyboard-accessible choice scoped to the selected library.
 * @returns Labeled ordering selector.
 */
function orderControl() {
  const caption = document.createElement("label");
  caption.textContent = "Order articles";
  caption.className = "article-order";
  const select = document.createElement("select");
  for (const [value, text] of [
    ["recorded", "Recorded order"],
    ["recent", "Most recently confirmed first"],
    ["title", "Title A–Z"],
  ] as const) {
    const option = document.createElement("option");
    option.textContent = text;
    option.value = value;
    select.append(option);
  }
  caption.append(select);
  return { caption, select };
}

/**
 * Move existing elements as needed and preserve focus on any moved control.
 * @param rows - Original list element.
 * @param entries - Rows and titles in feed order.
 * @param order - Selected display order.
 */
function orderRows(
  rows: HTMLElement,
  entries: { row: HTMLElement; title: string | null }[],
  order: string,
) {
  let ordered = entries.map(({ row }) => row);
  if (order === "recent") ordered.reverse();
  if (order === "title") {
    const indices = titleOrder(entries.map(({ title }) => title));
    ordered = Array.from(indices, (index) => ordered[index]).filter(
      (row) => row !== undefined,
    );
  }
  const focused = document.activeElement;
  if (ordered.every((row, index) => rows.children[index] === row)) return;
  rows.replaceChildren(...ordered);
  if (focused && focused instanceof HTMLElement && rows.contains(focused))
    focused.focus();
}

/**
 * Own the displayed rows, selection-scoped ordering and total confirmed count.
 * @returns List controls and callbacks for reconciling the confirmed prefix.
 */
export function articleLibraryRows() {
  const status = document.createElement("p");
  status.textContent = "Loading articles…";
  status.setAttribute("role", "status");
  const rows = document.createElement("ol");
  const displayed = new Map<string, HTMLElement>();
  const order = orderControl();
  const note = document.createElement("small");
  note.className = "article-order-note";
  note.textContent = "Row numbers show recorded order.";
  const count = document.createElement("p");
  count.setAttribute("role", "status");
  const entries: { row: HTMLElement; title: string | null }[] = [];
  const reorder = () => {
    orderRows(rows, entries, order.select.value);
  };
  order.select.onchange = reorder;
  const append = (
    summary: { id: string; title: string | null },
    row: HTMLElement,
  ) => {
    rows.append(row);
    displayed.set(summary.id, row);
    entries.push({ row, title: summary.title });
  };
  const update = (previous: number) => {
    if (previous !== displayed.size || !count.textContent)
      count.textContent = `${String(displayed.size)} confirmed ${displayed.size === 1 ? "article" : "articles"}.`;
    if (previous !== displayed.size) reorder();
    status.textContent = displayed.size
      ? ""
      : "No offline articles in this library.";
  };
  return {
    displayed,
    status,
    elements: [status, order.caption, note, count, rows],
    append,
    update,
  };
}
