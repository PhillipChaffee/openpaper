/// <reference lib="dom" />

/** Extract visible article text and selected scalar offsets in an isolated browser world.
 * @returns A reader marker without page data, or the top-frame source and its selections.
 */
export function readActivePage() {
  if (document.designMode === "on")
    throw new Error("Editable document: use Save URL.");
  // Older open tabs and cached offline shells have both library elements.
  const readers =
    "html[data-openpaper-reader], #session-library ~ template#library-controls";
  if (document.querySelector(readers)) return "reader" as const;
  const url = location.origin + location.pathname;
  const root = document.querySelector("article, main") ?? document.body;
  const excluded =
    "form,input,textarea,select,button,[contenteditable],script,style,noscript,template,[hidden],[inert],[aria-hidden=true],svg,canvas";
  const visibility = { visibilityProperty: true, opacityProperty: true };
  const visible = (node: Node) => {
    const parent = node.parentElement;
    if (!parent || parent.closest(excluded)) return false;
    const box = document.createRange();
    box.selectNodeContents(node);
    return box.getClientRects().length && parent.checkVisibility(visibility);
  };
  const selection = window.getSelection();
  const range = selection?.rangeCount === 1 ? selection.getRangeAt(0) : null;
  const boundary = (container: Node, offset: number) => {
    const project =
      root.contains(container) &&
      (container instanceof Element
        ? !container.closest(excluded)
        : visible(container) && !container.textContent?.trim());
    return (node: Node, base: number, edge: number) => {
      if (node === container) return base + offset;
      if (project && range?.comparePoint(node, edge) === 0) return base + edge;
      return undefined;
    };
  };
  const from = range && boundary(range.startContainer, range.startOffset);
  const to = range && boundary(range.endContainer, range.endOffset);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  let base = 0;
  let start: number | undefined;
  let end: number | undefined;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = visible(node) ? node.textContent : null;
    if (!value?.trim()) continue;
    start ??= from?.(node, base, 0);
    end = to?.(node, base, value.length) ?? end;
    parts.push(value);
    base += value.length + 1;
  }
  const text = parts.join("\n");
  const selections: { quote: string; range: [string, string] }[] = [];
  // An unmapped boundary makes the slice empty.
  const quote = text.slice(start ?? text.length, end ?? 0);
  // In Unicode mode a surrogate pair is one scalar and an unpaired surrogate is invalid.
  const bounded = /^[^\uD800-\uDFFF]{1,4096}$/u;
  if (bounded.test(quote) && /[^\s\p{White_Space}]/u.test(quote)) {
    const begin = Array.from(text.slice(0, start)).length;
    const limit = begin + Array.from(quote).length;
    selections.push({ quote, range: [String(begin), String(limit)] });
  }
  const rawTitle: unknown = document.title;
  const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
  return { url, text, selections, title };
}

export type PageSnapshot = Exclude<ReturnType<typeof readActivePage>, "reader">;

export const readerHelp =
  "Openpaper reader tabs are private. Open the original article in another tab to save its text.";
