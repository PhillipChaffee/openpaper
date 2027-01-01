/// <reference lib="dom" />

type SavedPage = {
  title: string | null;
  url: string;
  text: string;
  selection: { start: number; end: number } | null;
  parts?: {
    index: number;
    count: number;
    passage: number | null;
    open: (index: number) => Promise<SavedPage>;
  };
};

/** Display only the source host, so the path and query never become navigation.
 * @param raw - Source of the locally verified copy.
 * @returns A web host, or an empty string for an unusable source.
 */
function sourceHost(raw: string): string {
  try {
    const url = new URL(raw);
    return ["http:", "https:"].includes(url.protocol) ? url.host : "";
  } catch {
    return "";
  }
}

/** Check that slicing would reproduce the entire selected interval.
 * @param page - Saved text with half-open UTF-16 offsets.
 * @returns Whether the range is absent or within the text.
 */
function readableRange(page: SavedPage): boolean {
  const range = page.selection;
  return (
    range === null ||
    (Number.isInteger(range.start) &&
      Number.isInteger(range.end) &&
      range.start >= 0 &&
      range.end > range.start &&
      range.end <= page.text.length)
  );
}

/** Focus the reading destination without letting the browser center a long mark.
 * @param target - Heading or passage announced at this reading position.
 * @param top - Element to place at the start of the viewport with its CSS scroll margin.
 */
function reveal(target: HTMLElement, top = target): void {
  target.focus({ preventScroll: true });
  top.scrollIntoView({ block: "start" });
}

/** Replace the article body with literal text nodes and its one verified occurrence.
 * @param doc - Extension reader document.
 * @param text - Body container, whose textContent must equal the saved text.
 * @param page - Saved copy with half-open UTF-16 offsets.
 * @returns The passage to focus, when the copy contains a selection.
 */
function renderBody(doc: Document, text: HTMLElement, page: SavedPage) {
  if (!page.selection) {
    text.replaceChildren(page.text);
    return null;
  }
  const { start, end } = page.selection;
  const mark = doc.createElement("mark");
  mark.id = "saved-passage";
  mark.tabIndex = -1;
  mark.textContent = page.text.slice(start, end);
  text.replaceChildren(page.text.slice(0, start), mark, page.text.slice(end));
  return mark;
}

/** Locate the static controls for the mounted reader.
 * @param doc - Local reader document.
 * @returns Reading surface and its controls.
 */
function controls(doc: Document) {
  const element = (id: string) =>
    doc.getElementById("saved-" + id) as HTMLElement;
  return {
    status: element("status"),
    article: element("article"),
    title: element("title"),
    source: element("source"),
    text: element("text"),
    jump: element("jump"),
    start: element("start"),
    part: element("part"),
    previous: element("previous"),
    next: element("next"),
  };
}

type Controls = ReturnType<typeof controls>;
type Destination = "beginning" | "passage";
type RenderOptions = {
  destination?: Destination;
  onRender?: (hasPassage: boolean) => void;
};
type Navigate = (index: number, destination: Destination) => Promise<void>;
const currentView = new WeakMap<Document, symbol>();

/** Clear controls before rendering a replacement.
 * @param ui - Static reader controls.
 */
function resetNavigation(ui: Controls) {
  for (const control of [ui.jump, ui.previous, ui.next]) {
    control.hidden = true;
    control.onclick = null;
  }
  ui.start.onclick = null;
  ui.part.hidden = true;
  ui.part.replaceChildren();
}

/** Keep the extension URL when a native link or button activates.
 * @param element - Control to expose.
 * @param action - Reading action.
 */
function bind(element: HTMLElement, action: () => void) {
  element.hidden = false;
  element.onclick = (event) => {
    event.preventDefault();
    action();
  };
}

/** Connect only destinations available from this part.
 * @param ui - Static reader controls.
 * @param page - Current verified page.
 * @param navigate - Move within the saved copy.
 */
function bindNavigation(ui: Controls, page: SavedPage, navigate: Navigate) {
  bind(ui.start, () => void navigate(0, "beginning"));
  const parts = page.parts;
  if (!parts) {
    if (page.selection) bind(ui.jump, () => void navigate(0, "passage"));
    return;
  }
  const { index, count, passage } = parts;
  ui.part.textContent = `Part ${String(index + 1)} of ${String(count)}`;
  ui.part.hidden = false;
  if (passage !== null) bind(ui.jump, () => void navigate(passage, "passage"));
  if (index > 0) bind(ui.previous, () => void navigate(index - 1, "beginning"));
  if (index + 1 < count)
    bind(ui.next, () => void navigate(index + 1, "beginning"));
}

/** Open the saved copy at its verified passage or beginning.
 * @param doc - The saved-page extension document.
 * @param page - The storage adapter's verified page, or null when unavailable.
 * @param options - Reading destination and optional actions for the visible passage.
 * @param options.destination - Focus target when navigating between parts.
 * @param options.onRender - Updates optional actions for the passage in this part.
 */
export function showSavedPage(
  doc: Document,
  page: SavedPage | null,
  options: RenderOptions = {},
): void {
  const { destination = "passage", onRender } = options;
  const view = Symbol();
  const address = doc.URL;
  const isCurrent = () => currentView.get(doc) === view && doc.URL === address;
  currentView.set(doc, view);
  const ui = controls(doc);
  resetNavigation(ui);
  const host = page && sourceHost(page.url);
  if (!page || !host || !readableRange(page)) {
    ui.article.hidden = true;
    ui.title.replaceChildren();
    ui.source.replaceChildren();
    ui.text.replaceChildren();
    ui.status.textContent =
      "Saved copy unavailable. This copy could not be verified. Open another saved page from the extension, or save the original article again.";
    onRender?.(false);
    reveal(ui.status);
    return;
  }

  ui.status.textContent = "Saved on this device";
  ui.title.textContent = page.title?.trim() ? page.title : host;
  ui.source.textContent = ui.title.textContent === host ? "" : host;
  const mark = renderBody(doc, ui.text, page);
  ui.article.hidden = false;
  const focus = (where: Destination) => {
    if (where === "passage" && mark) reveal(mark);
    else reveal(ui.title, ui.status);
  };
  let latest = 0;
  let changingPart = false;
  bindNavigation(ui, page, async (index, where) => {
    if (!isCurrent()) return;
    const request = ++latest;
    if (!page.parts || index === page.parts.index) {
      if (changingPart) onRender?.(mark !== null);
      changingPart = false;
      focus(where);
      return;
    }
    changingPart = true;
    onRender?.(false);
    let result: SavedPage | null;
    try {
      result = await page.parts.open(index);
    } catch {
      result = null;
    }
    if (request === latest && isCurrent())
      showSavedPage(doc, result, { ...options, destination: where });
  });
  onRender?.(mark !== null);
  focus(destination);
}
