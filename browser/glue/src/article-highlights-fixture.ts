import { vi } from "vitest";
import { articleHighlights } from "./article-highlights";
import type { connectHighlights } from "./article-annotation-reader";
import type { ReadingNavigation } from "./reading-position";
import { articleHighlightStore } from "./article-highlight-store";
import { db, binding, ref, text } from "./article-highlight-store-fixture";

class Control extends EventTarget {
  children: Control[] = [];
  parent?: Control;
  textContent = "";
  value = "";
  hidden = false;
  disabled = false;
  readOnly = false;
  open = false;
  selectionStart = 0;
  selectionEnd = 0;
  selectionDirection: "forward" | "backward" | "none" = "none";
  scrollTop = 0;
  className = "";
  download = "";
  href = "";
  onclick: (() => Promise<void>) | null = null;
  firstChild?: object;
  childNodes: object[] = [];
  setAttribute = vi.fn();
  focus = vi.fn(() => {
    Object.assign(document, { activeElement: this });
  });
  setSelectionRange = vi.fn(
    (
      start: number,
      end: number,
      direction: "forward" | "backward" | "none",
    ) => {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
    },
  );
  classList = { toggle: vi.fn() };
  scrollIntoView = vi.fn();
  getBoundingClientRect = (): {
    top: number;
    bottom: number;
    height?: number;
  } => ({ top: 100, bottom: 500, height: 0 });
  style = { setProperty: vi.fn() };
  constructor(public tag: string) {
    super();
  }
  get isConnected(): boolean {
    return this.tag === "root" || !!this.parent?.isConnected;
  }
  get parentNode(): Control | null {
    return this.parent ?? null;
  }
  contains(node: Control): boolean {
    return this === node || this.children.some((child) => child.contains(node));
  }
  append(...nodes: Control[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  after(node: Control) {
    if (!this.parent) throw Error("Detached body");
    node.parent = this.parent;
    this.parent.children.splice(
      this.parent.children.indexOf(this) + 1,
      0,
      node,
    );
  }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    delete this.parent;
  }
  closest(selector: string): Control | null {
    if (
      selector === "details:not([open])" &&
      this.tag === "details" &&
      !this.open
    )
      return this;
    return this.parent?.closest(selector) ?? null;
  }
  replaceChildren(...nodes: Control[]) {
    for (const node of this.children) delete node.parent;
    this.children = [];
    this.append(...nodes);
  }
  get(label: string): Control {
    if (
      this.textContent === label ||
      this.className === label ||
      this.tag === label
    )
      return this;
    for (const child of this.children) {
      try {
        return child.get(label);
      } catch {
        /* Continue searching. */
      }
    }
    throw Error("Missing control: " + label);
  }
  click() {
    this.dispatchEvent(new Event("click"));
    void this.onclick?.();
  }
}

export class Plaintext {
  constructor(public data: string) {}
}

/** Supply native selection and geometry probes for the canonical article node.
 * @param body - Focusable reading viewport.
 * @param node - Its exact plaintext node.
 * @returns Browser event targets and current range coordinates.
 */
function selectionEnvironment(body: Control, node: Plaintext) {
  const range = {
    startContainer: node,
    endContainer: node,
    startOffset: 3,
    endOffset: 9,
    collapsed: false,
    getBoundingClientRect: () => ({ top: 200, bottom: 250 }),
  };
  const selection = {
    rangeCount: 1,
    isCollapsed: false,
    getRangeAt: () => range,
    removeAllRanges: vi.fn(),
  };
  const document = Object.assign(new EventTarget(), {
    createElement: vi.fn((tag: string) => new Control(tag)),
    getSelection: () => selection,
    activeElement: body,
  });
  vi.stubGlobal("document", document);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { innerHeight: 720 }),
  );
  vi.stubGlobal("Text", Plaintext);
  return { document, selection, range };
}

/** Capture body invalidation while keeping observer cleanup measurable.
 * @returns Mutation delivery and disconnection probes.
 */
function mutationEnvironment() {
  const disconnect = vi.fn();
  const callbacks = new Set<() => void>();
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(private readonly callback: () => void) {
        callbacks.add(callback);
      }
      observe = vi.fn();
      disconnect() {
        callbacks.delete(this.callback);
        disconnect();
      }
      takeRecords = () => [];
    },
  );
  return {
    notify: () => {
      for (const callback of callbacks) callback();
    },
    disconnect,
  };
}

/** Mount real offline highlight storage beside the original text and its navigation.
 * @param decorate - Optional store wrapper to delay or deny operations.
 * @param source - Exact immutable article and corresponding store reference.
 * @param annotations - Optional selected sync session for the same article.
 * @returns A live reader, native selection probe and cleanup.
 */
export function setup(
  decorate: (
    store: ReturnType<typeof articleHighlightStore>,
  ) => ReturnType<typeof articleHighlightStore> = (value) => value,
  source = { text, ref },
  annotations?: Parameters<typeof connectHighlights>[0],
) {
  const host = new Control("root");
  const body = new Control("body");
  const node = new Plaintext(source.text);
  body.firstChild = node;
  body.childNodes = [node];
  body.textContent = source.text;
  host.append(body);
  const environment = selectionEnvironment(body, node);
  const mutations = mutationEnvironment();
  const navigation = {
    text: source.text,
    current: vi.fn(() => 0),
    span: vi.fn(),
    seek: vi.fn(),
  } as ReadingNavigation;
  const current = vi.fn(() => true);
  const stop = articleHighlights(body as unknown as HTMLElement, navigation, {
    host: host as unknown as HTMLElement,
    title: "Saved study title 😀",
    annotations,
    current,
    open: (guard) => {
      guard();
      return decorate(
        articleHighlightStore(db, binding, source.ref, source.text, guard),
      );
    },
  });
  return {
    host,
    body,
    ...environment,
    navigation,
    current,
    stop,
    ...mutations,
  };
}
