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
  const selection = window.getSelection();
  const range =
    selection?.rangeCount === 1 ? selection.getRangeAt(0) : undefined;
  const boundary = (container: Node, offset: number) => {
    const element =
      container instanceof Element &&
      root.contains(container) &&
      !container.closest(excluded);
    return (node: Node, base: number, edge: number) => {
      if (node === container) return base + offset;
      if (element && range?.comparePoint(node, edge) === 0) return base + edge;
      return undefined;
    };
  };
  const from = range && boundary(range.startContainer, range.startOffset);
  const to = range && boundary(range.endContainer, range.endOffset);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  let base = 0;
  const visibility = { visibilityProperty: true, opacityProperty: true };
  let start: number | undefined;
  let end: number | undefined;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || parent.closest(excluded)) continue;
    const box = document.createRange();
    box.selectNodeContents(node);
    if (!box.getClientRects().length || !parent.checkVisibility(visibility))
      continue;
    const value = node.textContent ?? "";
    if (!value.trim()) continue;
    start ??= from?.(node, base, 0);
    end = to?.(node, base, value.length) ?? end;
    parts.push(value);
    base += value.length + 1;
  }
  const text = parts.join("\n");
  const selections: { quote: string; range: [string, string] }[] = [];
  const quote =
    start === undefined || end === undefined ? "" : text.slice(start, end);
  // In Unicode mode a surrogate pair is one scalar and an unpaired surrogate is invalid.
  const bounded = /^[^\uD800-\uDFFF]{1,4096}$/u;
  if (bounded.test(quote) && /[^\s\p{White_Space}]/u.test(quote)) {
    const begin = Array.from(text.slice(0, start)).length;
    const limit = begin + Array.from(quote).length;
    selections.push({ quote, range: [String(begin), String(limit)] });
  }
  return { url, text, selections, title: document.title.trim() };
}

export type PageSnapshot = Exclude<ReturnType<typeof readActivePage>, "reader">;

export const readerHelp =
  "Openpaper reader tabs are private. Open the original article in another tab to save its text.";
