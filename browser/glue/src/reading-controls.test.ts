import { afterEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { article_word_ends } from "../../../target/browser-store/openpaper_browser";
import { initializeStore } from "./web";
import { readingControls } from "./reading-controls";

await initializeStore({ module_or_path: browserStoreBinary() });

class Control {
  parent?: Control;
  children: Control[] = [];
  name = "";
  className = "";
  textContent = "";
  value = "";
  hidden = false;
  open = false;
  onclick: (() => void) | null = null;
  ontoggle: (() => void) | null = null;
  onkeydown: ((event: KeyboardEvent) => void) | null = null;
  setAttribute = vi.fn();
  focus = vi.fn();
  constructor(public tag: string) {}

  append(...nodes: Control[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }

  after(node: Control) {
    if (!this.parent) throw Error("Control is not mounted");
    node.parent = this.parent;
    this.parent.children.splice(
      this.parent.children.indexOf(this) + 1,
      0,
      node,
    );
  }

  get(label: string): Control {
    if (this.textContent === label || this.className === label) return this;
    for (const child of this.children) {
      try {
        return child.get(label);
      } catch {
        // Continue with the remaining children.
      }
    }
    throw Error("Control not found: " + label);
  }
}

/** Mount the shipped reading actions and connect them to a verified scalar stream.
 * @param text - Exact article text represented by the actual Rust word ends.
 * @returns The mounted tools, current anchor probe and lifecycle callbacks.
 */
function setup(text: string) {
  vi.useFakeTimers();
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: (tag: string) => new Control(tag),
  });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  const root = new Control("root");
  const { tools } = readingControls();
  const find = tools.panel as unknown as Control;
  root.append(find);
  const seek = vi.fn();
  const current = vi.fn(() => 3);
  const close = tools.bind(
    { text, current, seek, span: vi.fn() },
    article_word_ends(text),
  );
  return { root, find, seek, current, close };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("binds Folio's optional disclosure to the actual Unicode Wasm cursor", () => {
  const f = setup("😀 “Café,” مرحبا 雪!");
  const panel = f.root.get("article-pace");
  const word = panel.get("article-pace-word");
  const play = panel.get("Play");
  expect(f.root.children).toEqual([f.find, panel]);
  expect(panel.name).toBe(f.find.name);
  expect(panel.hidden).toBe(false);
  expect(panel.open).toBe(false);
  expect(f.current).not.toHaveBeenCalled();
  panel.open = true;
  panel.ontoggle?.();
  expect(word.textContent).toBe("“Café,”");
  panel.get("Next word").onclick?.();
  expect(word.textContent).toBe("مرحبا");
  expect(f.seek).toHaveBeenCalledWith(11);
  play.onclick?.();
  const preventDefault = vi.fn();
  panel.onkeydown?.({
    key: "Escape",
    isComposing: true,
    preventDefault,
  } as unknown as KeyboardEvent);
  expect(panel.open).toBe(true);
  panel.onkeydown?.({
    key: "Enter",
    isComposing: false,
    preventDefault,
  } as unknown as KeyboardEvent);
  expect(panel.open).toBe(true);
  vi.advanceTimersByTime(200);
  expect(word.textContent).toBe("雪!");
  panel.onkeydown?.({
    key: "Escape",
    isComposing: false,
    preventDefault,
  } as unknown as KeyboardEvent);
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(panel.get("Paced reading").focus).toHaveBeenCalledOnce();
  expect(panel.open).toBe(false);
  expect(f.seek).toHaveBeenLastCalledWith(17);
  expect(play.textContent).toBe("Play");
  expect(vi.getTimerCount()).toBe(0);
  f.close();
  expect(panel.hidden).toBe(true);
  expect(f.find.hidden).toBe(true);
  expect(panel.onkeydown).toBeNull();
});

it("leaves Find available when the verified article has no supported words", () => {
  const f = setup("😀 … !\n");
  expect(f.root.children).toEqual([f.find]);
  expect(f.find.hidden).toBe(false);
  expect(f.current).not.toHaveBeenCalled();
  f.close();
  expect(f.find.hidden).toBe(true);
});
