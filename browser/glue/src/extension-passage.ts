/// <reference lib="dom" />

type Passage = {
  url: string;
  blob: string;
  length: number;
  start: number;
  end: number;
  /** Ordered native gaps. Older captures supply no evidence for line feeds. */
  joins?: string;
};

type DispatchProof = {
  addressHash: string;
  timeOrigin: number;
  entryId: string | null;
};

/** Recheck the page address and the document's privacy boundaries on each traversal.
 * @param url - Canonical saved source address without a query or fragment.
 * @returns The visible article root in an eligible top-level document.
 */
function articleRoot(url: string) {
  const address = new URL(location.href);
  const readers =
    "html[data-openpaper-reader], #session-library ~ template#library-controls";
  const privateFocus = "form,input,textarea,select,button,[contenteditable]";
  if (
    window.top !== window ||
    !["http:", "https:"].includes(address.protocol) ||
    address.username ||
    address.password ||
    address.origin + address.pathname !== url ||
    document.designMode === "on" ||
    document.querySelector(readers) ||
    document.activeElement?.closest(privateFocus)
  )
    return null;
  return document.querySelector("article, main") ?? document.body;
}

/** Return visible nonempty capture text without reading content inside private elements.
 * @param node - Candidate text in article order.
 * @returns The unmodified text used in the frozen projection or null for an omission.
 */
function passagePart(node: Node) {
  const excluded =
    "form,input,textarea,select,button,[contenteditable],script,style,noscript,template,[hidden],[inert],[aria-hidden=true],svg,canvas";
  const parent = node.parentElement;
  if (!parent || parent.closest(excluded)) return null;
  const visibility = { visibilityProperty: true, opacityProperty: true };
  if (!parent.checkVisibility(visibility)) return null;
  const box = document.createRange();
  box.selectNodeContents(node);
  const value = box.getClientRects().length ? node.textContent : null;
  return value?.trim() ? value : null;
}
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

/** Map only complete native endpoints while projecting the same text nodes as capture.
 * @param root - Top-level capture root.
 * @param target - UTF-16 offsets in the newline-separated projection.
 * @returns Fresh text and a range, or null for private or unmappable boundaries.
 */
function projectPassage(root: Element, target: Passage) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  const range = document.createRange();
  let base = 0;
  let previous: Node | undefined;
  let joins = "";
  const mapped = { start: false, end: false };
  const append = (node: Node, value: string) => {
    const limit = base + value.length;
    if (target.start < limit && target.end > base) {
      if (!selectable(node)) return false;
      if (previous) {
        const join = passageJoin(previous, node);
        if (!join) return false;
        joins += join;
      }
      previous = node;
    }
    if (target.start >= base && target.start < limit) {
      range.setStart(node, target.start - base);
      mapped.start = true;
    }
    if (target.end > base && target.end <= limit) {
      range.setEnd(node, target.end - base);
      mapped.end = true;
    }
    parts.push(value);
    base = limit + 1;
    return true;
  };
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = passagePart(node);
    if (value && !append(node, value)) return null;
  }
  if (!mapped.start || !mapped.end) return null;
  const text = parts.join("\n");
  const lineFeeds = text.slice(target.start, target.end).split("\n").length - 1;
  if (joins && joins.length !== lineFeeds) return null;
  if ((lineFeeds || target.joins !== undefined) && target.joins !== joins)
    return null;
  return { text, range };
}

/** Hash only a byte-length match. Unavailable WebCrypto rejects in the caller.
 * @param text - Transient visible projection in this isolated world.
 * @param target - Previously verified source identity.
 * @returns Whether the UTF-8 bytes still identify the saved source.
 */
async function verifiedText(text: string, target: Passage) {
  const quote = text.slice(target.start, target.end);
  if (
    /[\uD800-\uDFFF]/u.test(text) ||
    !/^[^\uD800-\uDFFF]{1,4096}$/u.test(quote) ||
    !/[^\s\p{White_Space}]/u.test(quote)
  )
    return false;
  const bytes = new TextEncoder().encode(text);
  if (bytes.length !== target.length) return false;
  return matchesDigest(bytes, target.blob);
}

/** Compare transient bytes to their expected lowercase SHA-256 identity.
 * @param bytes - UTF-8 encoding of the full address or the page projection.
 * @param expected - Digest independently supplied by the popup.
 * @returns Whether WebCrypto produced the expected identity.
 */
async function matchesDigest(bytes: Uint8Array<ArrayBuffer>, expected: string) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const radix = 16;
  const width = 2;
  const hex = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(radix).padStart(width, "0"),
  );
  return hex.join("") === expected;
}

type ScrollPositions = Map<Element, { left: number; top: number }>;

/** Center the first line when it falls outside the middle half of a scrolling container.
 * @param range - A freshly mapped native range.
 * @param positions - Original offsets for containers asked to scroll.
 */
function revealRange(range: Range, positions: ScrollPositions) {
  const start = range.startContainer.parentElement;
  const middle = 0.5;
  const comfortRadius = 0.25;
  for (let container = start; container; container = container.parentElement) {
    const box = range.getClientRects()[0];
    if (!box) return;
    const viewport = container === document.scrollingElement;
    const bounds = container.getBoundingClientRect();
    const top = viewport ? 0 : bounds.top + container.clientTop;
    const left = viewport ? 0 : bounds.left + container.clientLeft;
    const height = container.clientHeight;
    const distance = box.top + box.height * middle - (top + height * middle);
    const dy = Math.abs(distance) > height * comfortRadius ? distance : 0;
    const dx =
      Math.min(0, box.left - left) +
      Math.max(0, box.right - left - container.clientWidth);
    if (dy || dx) {
      positions.set(container, {
        left: container.scrollLeft,
        top: container.scrollTop,
      });
      container.scrollBy({ top: dy, left: dx, behavior: "instant" });
    }
  }
}

/** Restore prior scroll positions if the verified native selection cannot be applied.
 * @param range - Freshly verified source endpoints.
 * @param selection - Native selection for the same document.
 * @param stillCurrent - Recheck the document after revealing the range.
 * @returns Whether the native selection and reading position were committed.
 */
function applyPassageRange(
  range: Range,
  selection: Selection,
  stillCurrent: () => boolean,
) {
  const source = document;
  const positions: ScrollPositions = new Map();
  try {
    revealRange(range, positions);
    if (!stillCurrent()) return false;
    selection.setBaseAndExtent(
      range.startContainer,
      range.startOffset,
      range.endContainer,
      range.endOffset,
    );
    positions.clear();
    return true;
  } finally {
    if (document === source) {
      for (const [element, position] of positions) {
        if (
          element.ownerDocument === source &&
          element.isConnected &&
          (element.scrollLeft !== position.left ||
            element.scrollTop !== position.top)
        )
          element.scrollTo({ ...position, behavior: "instant" });
      }
    }
  }
}

/** Observe transitions that can leave the address and visibility unchanged after hashing.
 * @param proof - Document lifetime and optional history entry observed before dispatch.
 * @param lifetime - Aborted on a transition or when this selection attempt finishes.
 * @returns Whether the initial visible document, address and history entry still apply.
 */
function watchPassagePage(proof: DispatchProof, lifetime: AbortController) {
  const doc = document;
  const href = location.href;
  const navigation = (window as { navigation?: Navigation }).navigation;
  const entry = navigation?.currentEntry;
  const cancel = () => {
    lifetime.abort();
  };
  const options = { signal: lifetime.signal, capture: true };
  doc.addEventListener("visibilitychange", cancel, options);
  window.addEventListener("pagehide", cancel, options);
  if (navigation)
    navigation.addEventListener("currententrychange", cancel, options);
  else {
    window.addEventListener("popstate", cancel, options);
    window.addEventListener("hashchange", cancel, options);
  }
  return () =>
    !lifetime.signal.aborted &&
    Number.isFinite(proof.timeOrigin) &&
    proof.timeOrigin > 0 &&
    performance.timeOrigin === proof.timeOrigin &&
    (entry?.id ?? null) === proof.entryId &&
    document === doc &&
    doc.visibilityState === "visible" &&
    location.href === href &&
    navigation?.currentEntry === entry;
}

/** Select a verified saved passage on the matching top-frame source.
 * Packaging places the private functions inside this function for isolated-world serialization.
 * @param target - Canonical address, UTF-8 byte identity and UTF-16 projection offsets.
 * @param proof - Transient address and document identity pinned by this toolbar gesture.
 * @returns Whether a visible native selection was restored.
 */
export async function selectSavedPassage(
  target: Passage,
  proof: DispatchProof,
): Promise<boolean> {
  const lifetime = new AbortController();
  try {
    const { start, end } = target;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end <= start
    )
      return false;
    const stillCurrent = watchPassagePage(proof, lifetime);
    if (!stillCurrent()) return false;
    const address = new TextEncoder().encode(location.href);
    if (!(await matchesDigest(address, proof.addressHash)) || !stillCurrent())
      return false;
    const root = articleRoot(target.url);
    const first = root && projectPassage(root, target);
    if (!first || !(await verifiedText(first.text, target))) return false;
    if (!stillCurrent() || articleRoot(target.url) !== root) return false;
    const fresh = projectPassage(root, target);
    const selection = window.getSelection();
    if (!fresh || fresh.text !== first.text || !selection) return false;
    return applyPassageRange(fresh.range, selection, stillCurrent);
  } catch {
    return false;
  } finally {
    lifetime.abort();
  }
}
