import { saveArticle } from "./article-export";
import type {
  articleHighlightStore,
  NoteFormat,
} from "./article-highlight-store";

type Store = Pick<ReturnType<typeof articleHighlightStore>, "exportNotes">;
const formats = [
  { value: "text", name: "Plain text", extension: "txt", mime: "text/plain" },
  {
    value: "markdown",
    name: "Markdown",
    extension: "md",
    mime: "text/markdown",
  },
  { value: "html", name: "HTML", extension: "html", mime: "text/html" },
  { value: "json", name: "JSON", extension: "json", mime: "application/json" },
] as const satisfies readonly {
  value: NoteFormat;
  name: string;
  extension: string;
  mime: string;
}[];
const failure = "Unable to export notes. Please try again.";

/** Construct the hidden, article-owned local download controls.
 * @returns Native labeled format selector, action and accessible status.
 */
function controls() {
  const panel = document.createElement("div");
  panel.className = "highlight-download";
  panel.hidden = true;
  const label = document.createElement("label");
  label.textContent = "Notes format";
  const select = document.createElement("select");
  for (const { value, name } of formats) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = name;
    select.append(option);
  }
  select.value = "text";
  label.append(select);
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Export notes";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  panel.append(label, button, status);
  return { panel, select, button, status };
}

/** Recognize removal of either control or its original ancestors during a read.
 * @param ui - Controls mounted within the active article at request time.
 * @param cancel - Invalidate the outstanding request on disconnection.
 * @returns Observer cleanup and a synchronous check for undelivered removals.
 */
function watchRemoval(ui: ReturnType<typeof controls>, cancel: () => void) {
  const original = new Set<Node>();
  for (const control of [ui.select, ui.button]) {
    for (let node: Node | null = control; node; node = node.parentNode) {
      original.add(node);
    }
  }
  const removed = (records: MutationRecord[]) =>
    records.some((record) =>
      Array.from(record.removedNodes).some((node) => original.has(node)),
    );
  const observer = new MutationObserver((records) => {
    if (removed(records)) cancel();
  });
  observer.observe(document, { childList: true, subtree: true });
  return {
    close: () => {
      observer.disconnect();
    },
    intact: () => !removed(observer.takeRecords()),
  };
}

/** Check that the visible panel still owns its original native controls.
 * @param ui - Controls created together for one article.
 * @param current - Fence for the active article and library selection.
 * @returns Whether the current mounted controls can accept a download.
 */
function available(ui: ReturnType<typeof controls>, current: () => boolean) {
  const { panel, button, select } = ui;
  return (
    !panel.hidden &&
    panel.isConnected &&
    panel.contains(button) &&
    panel.contains(select) &&
    current()
  );
}

/** Save the approved Rust document with its canonical local file type.
 * @param content - Complete exported notes from the checked checkpoint.
 * @param format - Selected fixed filename extension and UTF-8 MIME type.
 */
function saveNotes(content: string, format: (typeof formats)[number]) {
  saveArticle(
    new Blob([content], { type: format.mime + ";charset=utf-8" }),
    "openpaper-notes." + format.extension,
  );
}

/** Offer a one-article notes download from a fresh checked local checkpoint.
 * @param store - Export capability pinned to this article and replica.
 * @param title - Display title of the same verified article.
 * @param current - Whether this exact article view still owns the controls.
 * @returns Initially hidden panel, availability updater and irrevocable cleanup.
 */
export function highlightDownload(
  store: Store,
  title: string,
  current: () => boolean,
) {
  const ui = controls();
  const { panel, select, button, status } = ui;
  let stopped = false;
  let pending: ReturnType<typeof watchRemoval> | undefined;
  const active = () => !stopped && available(ui, current);
  const clear = () => {
    pending?.close();
    pending = undefined;
    button.disabled = select.disabled = false;
  };
  const present = (available: boolean) => {
    if (stopped) return;
    panel.hidden = !available;
    if (!available) {
      clear();
      status.textContent = "";
    }
  };
  button.onclick = async () => {
    if (!active() || pending) return;
    const format = formats.find(({ value }) => value === select.value);
    if (!format) {
      status.textContent = failure;
      return;
    }
    status.textContent = "";
    const watch = watchRemoval(ui, () => {
      if (pending === watch) clear();
    });
    pending = watch;
    button.disabled = select.disabled = true;
    const live = () => pending === watch && active() && watch.intact();
    try {
      const content = await store.exportNotes(title, format.value);
      if (live()) saveNotes(content, format);
    } catch {
      if (live()) status.textContent = failure;
    } finally {
      if (pending === watch) clear();
    }
  };
  return {
    panel,
    present,
    stop: () => {
      present(false);
      stopped = true;
      button.onclick = null;
    },
  };
}
