import { vi } from "vitest";
import {
  Control,
  first,
  list,
  librarySnapshot,
  second,
  setup,
  untitled,
} from "./articles-fixture";
import type { Binding } from "./confirmed";
import type { FavoriteControls } from "./favorite-controls";

const binding: Binding = {
  local: "local",
  remote: { account: "account", server: "server", library: "library" },
  device: "device",
  epoch: "epoch",
  incarnation: "incarnation",
  last_sequence: 0,
};

export class Element extends Control {
  id = "";
  className = "";
  classList = { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() };
  before(...nodes: Control[]) {
    for (const node of nodes) this.parent?.insertBefore(node, this);
  }
  after(...nodes: Control[]) {
    if (!this.parent) return;
    const { children } = this.parent;
    const next = children[children.indexOf(this) + 1] ?? null;
    for (const node of nodes) this.parent.insertBefore(node, next);
  }
  getClientRects = () => [0];
  closest = vi.fn();
  querySelector = (tag: string) => this.find(tag)[0] ?? null;
  click = () => this.onclick();
  dispatchEvent = () => {
    this.onchange();
  };
  onkeydown = vi.fn();
}

/** Model removal notifications and the lifecycle of each observer.
 * @returns Notify all currently observing callbacks.
 */
function removalEvents() {
  const removals = new Set<() => void>();
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(private readonly callback: () => void) {}
      observe = () => removals.add(this.callback);
      disconnect = () => removals.delete(this.callback);
    },
  );
  return () => {
    for (const callback of removals) callback();
  };
}

/** Mount the installed-reader entry point with deterministic browser storage and events.
 * @param favorites - Optional replica-specific favorites presentation and delivery callbacks.
 * @returns Retained controls and probes for this confirmed library.
 */
export function installed(favorites?: FavoriteControls) {
  const root = new Element("root");
  root.id = "offline-articles";
  const { show } = setup(root, binding, favorites);
  const doc = {
    createElement: (tag: string) => new Element(tag),
    getElementById: () => true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    activeElement: null as Control | null,
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("location", { hash: "" });
  const scrollTo = vi.fn();
  const events = new EventTarget();
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal(
    "window",
    Object.assign(events, {
      scrollX: 0,
      scrollY: 137,
      scrollTo,
      matchMedia: () => media,
    }),
  );
  const removed = removalEvents();
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  const articles = [
    { ...untitled, lifecycle: "Trashed" as const },
    { ...second, lifecycle: "Archived" as const },
    first,
  ];
  list.mockResolvedValue(librarySnapshot(articles, ["f"]));
  const button = (name: string) => {
    const item = root.find("button").find((node) => node.textContent === name);
    if (!item) throw Error("Missing " + name);
    return item;
  };
  const visibility = () => root.find("li").map((row) => !row.hidden);
  return {
    root,
    show,
    button,
    events,
    media,
    values,
    visibility,
    scrollTo,
    doc,
    removed,
  };
}
