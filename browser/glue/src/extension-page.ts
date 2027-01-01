/// <reference lib="dom" />

/** Extract visible article text and selected scalar offsets in an isolated browser world.
 * Optional passageJoins records tight, rendered-space and paragraph boundaries as t, s and p.
 * An empty string identifies line feeds within one text node. Unverified gaps omit the field.
 * @returns A reader marker without page data, or the top-frame source and its selections.
 */
// Browser scripting serializes this function without its module scope.
// eslint-disable-next-line max-lines-per-function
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
  /** Require a selectable light-DOM path with no detectable slot distribution.
   * Closed default slots on otherwise ordinary built-in hosts have no public light-DOM signal.
   * @param node - Visible text participating in the native selection.
   * @returns Whether the projected path can establish native privacy and spacing.
   */
  function selectable(node: Node) {
    // Standard HTML shadow hosts; autonomous custom elements are rejected along the ancestor path.
    const shadowHosts =
      "article,aside,blockquote,body,div,footer,h1,h2,h3,h4,h5,h6,header,main,nav,p,section,span";
    const parent = node.parentElement;
    if (!parent || !selectableStyle(parent) || (node as Text).assignedSlot)
      return false;
    for (let el: Element | null = parent; el; el = el.parentElement) {
      if (
        el.assignedSlot ||
        el.shadowRoot ||
        el.localName.includes("-") ||
        el.matches("slot,[is]") ||
        (el.matches("[slot]") &&
          (!(el.parentElement instanceof HTMLElement) ||
            el.parentElement.matches(shadowHosts)))
      )
        return false;
    }
    return true;
  }

  /** Measure an omitted text node without reading its surrounding content.
   * @param node - Gap between verified visible branches.
   * @returns Whether the gap occupies a positive rendered area.
   */
  function renderedGap(node: Node) {
    const box = document.createRange();
    box.selectNodeContents(node);
    return Array.from(box.getClientRects()).some(
      (rect) => rect.width > 0 && rect.height > 0,
    );
  }

  /** Accept collapsed ASCII source indentation along an ordinary paragraph edge.
   * @param node - Single intervening node in a verified paragraph or its parent.
   * @param style - Computed style of the node's immediate parent.
   * @returns Whether the node represents only unrendered indentation.
   */
  function indentation(node: Node, style: CSSStyleDeclaration) {
    return (
      node.nodeType === Node.TEXT_NODE &&
      style.whiteSpaceCollapse === "collapse" &&
      !renderedGap(node) &&
      /^[\t\n\r ]+$/u.test(node.nodeValue ?? "")
    );
  }

  /** Read layout only on visible, selectable ancestors of a verified boundary.
   * @param parent - Candidate wrapper or common parent.
   * @returns The current layout properties or null for an unsafe boundary.
   */
  function selectableStyle(parent: Element) {
    const style = getComputedStyle(parent);
    const visibility = { visibilityProperty: true, opacityProperty: true };
    return style.userSelect !== "none" && parent.checkVisibility(visibility)
      ? style
      : null;
  }

  /** Follow the outside edge of selectable inline wrappers or a single paragraph.
   * @param text - Visible endpoint of the gap.
   * @param side - Sibling direction toward the opposite endpoint.
   * @returns The branch bordering the gap, or null for an unsupported crossing.
   */
  function edge(text: Node, side: "nextSibling" | "previousSibling") {
    let node = text;
    while (node.parentElement) {
      const parent = node.parentElement;
      const style = selectableStyle(parent);
      if (!style) return null;
      const paragraph = parent.matches("p");
      const sibling = node[side];
      if (
        sibling &&
        !(paragraph && !sibling[side] && indentation(sibling, style))
      )
        break;
      if (
        !parent.matches("p,span,em,strong,b,i,u,s,small,mark,sub,sup,a,code") ||
        style.display !== (paragraph ? "block" : "inline") ||
        style.float !== "none" ||
        style.position !== "static"
      )
        return null;
      if (paragraph) return parent;
      node = parent;
    }
    return node;
  }

  /** Recognize only adjacent branches, with at most one allowed whitespace node.
   * @param left - Prior projected text node in this selection.
   * @param right - Next projected text node in this selection.
   * @returns A tight, space or paragraph marker, or null for an unsafe gap.
   */
  function passageJoin(left: Node, right: Node) {
    const a = edge(left, "nextSibling");
    const b = edge(right, "previousSibling");
    if (!a || !b || !a.parentElement || a.parentElement !== b.parentElement)
      return null;
    const style = selectableStyle(a.parentElement);
    if (!style || !["block", "inline", "flow-root"].includes(style.display))
      return null;
    const paragraph = (node: Node) =>
      node instanceof Element && node.matches("p");
    if (paragraph(a) !== paragraph(b)) return null;
    const gap = a.nextSibling;
    if (gap === b) return paragraph(a) ? "p" : "t";
    if (!gap || gap.nodeType !== Node.TEXT_NODE || gap.nextSibling !== b)
      return null;
    if (paragraph(a)) return indentation(gap, style) ? "p" : null;
    return a instanceof Element &&
      b instanceof Element &&
      gap.nodeValue === " " &&
      renderedGap(gap)
      ? "s"
      : null;
  }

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
  const nodes: Node[] = [];
  let base = 0;
  let start: number | undefined;
  let end: number | undefined;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = visible(node) ? node.textContent : null;
    if (!value?.trim()) continue;
    start ??= from?.(node, base, 0);
    end = to?.(node, base, value.length) ?? end;
    parts.push(value);
    nodes.push(node);
    base += value.length + 1;
  }
  const text = parts.join("\n");
  const endpoint = (
    container: Node,
    offset: number,
    side: "firstChild" | "lastChild",
  ) => {
    if (!(container instanceof Element)) return nodes.indexOf(container);
    // Only descend the selected edge. Skipped siblings can contain private material.
    const index = side === "firstChild" ? offset : offset - 1;
    let node: Node | null = container.childNodes.item(index);
    while (node instanceof Element && !node.closest(excluded))
      node = node[side];
    return node ? nodes.indexOf(node) : -1;
  };
  const evidence = (quote: string): { passageJoins?: string } => {
    if (!range || !quote.includes("\n")) return {};
    const first = endpoint(
      range.startContainer,
      range.startOffset,
      "firstChild",
    );
    const last = endpoint(range.endContainer, range.endOffset, "lastChild");
    if (first < 0 || last < first) return {};
    const nodesSelected = nodes.slice(first, last + 1);
    let joins = "";
    let prior: Node | undefined;
    for (const node of nodesSelected) {
      if (!selectable(node)) return {};
      if (prior) {
        const join = passageJoin(prior, node);
        if (!join) return {};
        joins += join;
      }
      prior = node;
    }
    // Mixed literal and inserted line feeds cannot be located from a compact join string.
    if (
      joins &&
      (quote.startsWith("\n") ||
        quote.endsWith("\n") ||
        joins.length !== quote.split("\n").length - 1)
    )
      return {};
    return { passageJoins: joins };
  };
  const capturedSelection = () => {
    const selections: { quote: string; range: [string, string] }[] = [];
    // An unmapped boundary makes the slice empty. The Unicode bound excludes unpaired surrogates.
    const quote = text.slice(start ?? text.length, end ?? 0);
    if (
      !/^[^\uD800-\uDFFF]{1,4096}$/u.test(quote) ||
      !/[^\s\p{White_Space}]/u.test(quote)
    )
      return { selections };
    const begin = Array.from(text.slice(0, start)).length;
    const limit = begin + Array.from(quote).length;
    selections.push({ quote, range: [String(begin), String(limit)] });
    return { selections, ...evidence(quote) };
  };
  const rawTitle: unknown = document.title;
  const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
  return { url, text, title, ...capturedSelection() };
}

export type PageSnapshot = Exclude<ReturnType<typeof readActivePage>, "reader">;

export const readerHelp =
  "Openpaper reader tabs are private. Open the original article in another tab to save its text.";
