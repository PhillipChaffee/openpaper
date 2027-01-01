/// <reference lib="dom" />

type SavedPage = {
  title: string | null;
  url: string;
  text: string;
  selection: { start: number; end: number } | null;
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

/** Show a verified copy or clear its contents when the local reader cannot open it.
 * @param doc - The saved-page extension document.
 * @param page - The storage adapter's verified page, or null when unavailable.
 */
export function showSavedPage(doc: Document, page: SavedPage | null): void {
  const element = (id: string) => doc.getElementById(id) as HTMLElement;
  const status = element("saved-status");
  const article = element("saved-article");
  const title = element("saved-title");
  const source = element("saved-source");
  const text = element("saved-text");
  const jump = element("saved-jump");
  const start = element("saved-start");
  const host = page && sourceHost(page.url);

  jump.hidden = true;
  jump.onclick = null;
  start.onclick = null;
  if (!page || !host || !readableRange(page)) {
    article.hidden = true;
    title.replaceChildren();
    source.replaceChildren();
    text.replaceChildren();
    status.textContent =
      "Saved copy unavailable. This copy could not be verified. Open another saved page from the extension, or save the original article again.";
    reveal(status);
    return;
  }

  status.textContent = "Saved on this device";
  title.textContent = page.title?.trim() ? page.title : host;
  source.textContent = title.textContent === host ? "" : host;
  const mark = renderBody(doc, text, page);
  article.hidden = false;
  start.onclick = (event) => {
    event.preventDefault();
    reveal(title, status);
  };
  if (mark) {
    jump.hidden = false;
    jump.onclick = (event) => {
      event.preventDefault();
      reveal(mark);
    };
    reveal(mark);
  } else {
    reveal(title, status);
  }
}
