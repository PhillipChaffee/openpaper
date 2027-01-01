import { vi } from "vitest";
import {
  articleAnnotationControls,
  type AnnotationView,
} from "./article-annotation-controls";

export class Element extends EventTarget {
  children: Element[] = [];
  parent: Element | undefined;
  textContent = "";
  className = "";
  dir = "";
  open = false;
  disabled = false;
  hidden = false;
  type = "";
  attributes = new Map<string, string>();
  constructor(readonly tag: string) {
    super();
  }
  get isConnected(): boolean {
    return this.tag === "root" || !!this.parent?.isConnected;
  }
  get text(): string {
    return (
      this.textContent + this.children.map((child) => child.text).join(" ")
    );
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
    if (key === "dir") this.dir = value;
  }
  append(...nodes: Element[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Element[]) {
    for (const node of this.children) node.parent = undefined;
    this.children = [];
    this.append(...nodes);
  }
  contains(node: Element): boolean {
    return this === node || this.children.some((child) => child.contains(node));
  }
  closest(selector: string): Element | null {
    if (
      selector === "details:not([open])" &&
      this.tag === "details" &&
      !this.open
    )
      return this;
    return this.parent?.closest(selector) ?? null;
  }
  focus() {
    Object.assign(document, { activeElement: this });
  }
  click() {
    this.dispatchEvent(new Event("click"));
  }
  all(tag: string): Element[] {
    return [
      ...(this.tag === tag ? [this] : []),
      ...this.children.flatMap((child) => child.all(tag)),
    ];
  }
  button(label: string): Element {
    const button = this.all("button").find(
      (entry) => entry.textContent === label,
    );
    if (!button) throw Error("Missing " + label);
    return button;
  }
}
const initial: AnnotationView = { mode: "off", status: "idle", conflicts: [] };
/** Assemble a browser-shaped DOM event and focus fixture.
 * @returns Native disclosure controls with isolated callbacks.
 */
export function setup() {
  const root = new Element("root");
  const document = {
    createElement: (tag: string) => new Element(tag),
    activeElement: root,
  };
  vi.stubGlobal("document", document);
  const active = vi.fn(() => true);
  const dispatch = vi.fn();
  const view = articleAnnotationControls(active, dispatch);
  const panel = view.panel as unknown as Element;
  root.append(panel);
  view.render(initial);
  return {
    ...view,
    root,
    document,
    panel,
    dispatch,
    active,
    set: (state: Partial<AnnotationView>) => {
      view.render({ ...initial, ...state });
    },
  };
}
