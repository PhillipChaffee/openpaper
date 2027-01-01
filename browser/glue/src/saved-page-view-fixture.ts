import { vi } from "vitest";

class ReaderElement {
  id = "";
  hidden = false;
  tabIndex = 0;
  nodes: (ReaderElement | string)[] = [];
  onclick: ((event: { preventDefault(): void }) => void) | null = null;
  scrollIntoView = vi.fn();
  focus = vi.fn();
  constructor(readonly tag: string) {}
  get textContent(): string {
    return this.nodes
      .map((n) => (typeof n === "string" ? n : n.textContent))
      .join("");
  }
  set textContent(value: string) {
    this.replaceChildren(value);
  }
  replaceChildren(...nodes: (ReaderElement | string)[]) {
    this.nodes = nodes;
  }
  click() {
    const event = { preventDefault: vi.fn() };
    this.onclick?.(event);
    return event;
  }
}

/** Model the reader's static controls and retain text-node boundaries across renders.
 * @returns The isolated document and its observable controls.
 */
export function savedReader() {
  const ui = {
    status: new ReaderElement("p"),
    article: new ReaderElement("article"),
    title: new ReaderElement("h1"),
    source: new ReaderElement("p"),
    text: new ReaderElement("div"),
    jump: new ReaderElement("a"),
    start: new ReaderElement("a"),
    part: new ReaderElement("p"),
    previous: new ReaderElement("button"),
    next: new ReaderElement("button"),
  };
  const elements = new Map(
    Object.entries(ui).map(([key, element]) => ["saved-" + key, element]),
  );
  const location = { href: "chrome-extension://test/saved-page.html#one" };
  const doc = {
    get URL() {
      return location.href;
    },
    title: "Saved copy · Openpaper",
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new ReaderElement(tag),
  };
  return { ui, location, doc: doc as unknown as Document };
}
