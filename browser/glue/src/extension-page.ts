/// <reference lib="dom" />

/** Extract visible article text and selected scalar offsets in an isolated browser world.
 * @returns Captured top-frame source and its selections.
 */
export function readActivePage() {
  if (document.designMode === "on")
    throw new Error("Editable document: use Save URL.");
  const url = location.origin + location.pathname;
  const root = document.querySelector("article, main") ?? document.body;
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
  const selections: { quote: string; range: [string, string] }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  let offset = 0;
  let start: number | undefined;
  let end: number | undefined;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (
      !parent ||
      parent.closest(
        "form,input,textarea,select,button,[contenteditable],script,style,noscript,template,[hidden],[inert],[aria-hidden=true],svg,canvas",
      )
    )
      continue;
    const box = document.createRange();
    box.selectNodeContents(node);
    if (
      !box.getClientRects().length ||
      !parent.checkVisibility({
        visibilityProperty: true,
        opacityProperty: true,
      })
    )
      continue;
    const value = node.textContent ?? "";
    if (!value.trim()) continue;
    offset += Number(parts.length > 0);
    if (node === range?.startContainer)
      start = offset + Array.from(value.slice(0, range.startOffset)).length;
    if (node === range?.endContainer)
      end = offset + Array.from(value.slice(0, range.endOffset)).length;
    parts.push(value);
    offset += Array.from(value).length;
  }
  const maxQuoteLength = 4096;
  const text = parts.join("\n");
  if (
    start !== undefined &&
    end !== undefined &&
    end > start &&
    end - start <= maxQuoteLength
  )
    selections.push({
      quote: Array.from(text).slice(start, end).join(""),
      range: [String(start), String(end)],
    });
  return { url, text, selections, title: document.title.trim() };
}
