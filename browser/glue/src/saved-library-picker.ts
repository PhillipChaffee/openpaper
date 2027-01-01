import type { Binding } from "./confirmed";

type LibraryChoice = { local: string; destination: Binding["remote"] };
const codeLength = 6;

/** Build compact labels in the order of the permitted choices. Numbers are
 * relative to the displayed list and resolve collisions without storing aliases.
 * @param picker - Native select with its existing placeholder.
 * @param choices - Independently validated, session-filtered replica choices.
 */
export function addSavedLibraryOptions(
  picker: HTMLSelectElement,
  choices: Iterable<LibraryChoice>,
) {
  const named = Array.from(choices, (choice) => ({
    choice,
    label: `Library ${choice.destination.library.slice(-codeLength)} · ${choice.local.slice(-codeLength)}`,
  }));
  const counts = new Map<string, number>();
  for (const { label } of named)
    counts.set(label, (counts.get(label) ?? 0) + 1);
  const numbers = new Map<string, number>();
  for (const { choice, label } of named) {
    const number = (numbers.get(label) ?? 0) + 1;
    numbers.set(label, number);
    const text =
      (counts.get(label) ?? 0) > 1 ? `${label} (${String(number)})` : label;
    picker.add(new Option(text, choice.local));
  }
}

/** Provide the four complete identifiers only for the verified selection.
 * @param picker - Native select inside its existing accessible label.
 * @returns Set or clear the disclosure without disturbing the current focus.
 */
export function mountLibraryDetails(picker: HTMLSelectElement) {
  const label = picker.parentElement;
  if (!label) return () => {};
  const doc = picker.ownerDocument;
  const details = doc.createElement("details");
  details.id = "saved-library-details";
  details.hidden = true;
  const summary = doc.createElement("summary");
  summary.textContent = "Library details";
  const identifiers = doc.createElement("dl");
  details.append(summary, identifiers);
  label.after(details);
  let shown: LibraryChoice | undefined;
  return (choice?: LibraryChoice) => {
    const next = picker.isConnected ? choice : undefined;
    if (next === shown) return;
    shown = next;
    details.open = false;
    details.hidden = !next;
    identifiers.replaceChildren();
    if (!next) return;
    const fields = [
      ["Account", next.destination.account],
      ["Server", next.destination.server],
      ["Library", next.destination.library],
      ["Local copy", next.local],
    ] as const;
    for (const [name, value] of fields) {
      const term = doc.createElement("dt");
      term.textContent = name;
      const definition = doc.createElement("dd");
      definition.textContent = value;
      identifiers.append(term, definition);
    }
  };
}
