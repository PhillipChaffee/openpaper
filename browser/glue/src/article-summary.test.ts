import { afterEach, expect, it, vi } from "vitest";
import { Element } from "./article-annotation-controls-fixture";
import { mountArticleSummary } from "./article-summary";
import { summaryInWorker } from "./article-summary-client";

vi.mock("./article-summary-client", () => ({ summaryInWorker: vi.fn() }));
const rank = vi.mocked(summaryInWorker);
const text = "🌲 Snow.";
const paintLabel = "Show in article";
const markName = "openpaper-summary";

class Control extends Element {
  onclick: (() => void) | null = null;
  onkeydown: ((event: KeyboardEvent) => void) | null = null;
  get parentNode() {
    return this.parent;
  }
  get firstChild() {
    return this.children[0];
  }
  get ownerDocument() {
    return document;
  }
  querySelector() {
    return null;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }
  removeAttribute(key: string) {
    this.attributes.delete(key);
  }
  scrollIntoView = vi.fn();
  override click() {
    this.onclick?.();
  }
}

/** Capture mutations until the fixture explicitly delivers them.
 * @returns Delivery for the most recently attached observer.
 */
function mutationProbe() {
  let changed: (records: Partial<MutationRecord>[]) => void = () => {};
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(callback: typeof changed) {
        changed = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  return (records: Partial<MutationRecord>[]) => {
    changed(records);
  };
}

/** Install an independent CSS highlight registry for this article.
 * @returns Registrations observable by the reader and newer openings.
 */
function highlightRegistry() {
  const marks = new Map<string, Highlight>();
  vi.stubGlobal("CSS", { highlights: marks });
  vi.stubGlobal(
    "Highlight",
    class {
      priority = 0;
    },
  );
  return marks;
}

/** Drive mutation deliveries and worker settlements independently for a single opening.
 * @param withSave - Expose explicit edit actions when supplied.
 * @returns Connected controls, observable selection effects and lifecycle probes.
 */
function setup(withSave = true) {
  const changed = mutationProbe();
  const host = new Control("root");
  const body = new Control("div");
  const node = new Control("text");
  node.textContent = text;
  body.append(node);
  host.append(body);
  vi.stubGlobal("document", {
    createElement: (tag: string) => new Control(tag),
  });
  const marks = highlightRegistry();
  const current = vi.fn(() => true);
  const seek = vi.fn();
  const save =
    vi.fn<NonNullable<Parameters<typeof mountArticleSummary>[0]["save"]>>();
  const stop = mountArticleSummary({
    host: host as unknown as HTMLElement,
    body: body as unknown as HTMLElement,
    current,
    navigation: {
      text,
      seek,
      current: () => 0,
      span: (start, end) =>
        ({
          commonAncestorContainer: node,
          toString: () => Array.from(text).slice(start, end).join(""),
        }) as unknown as Range,
    },
    save: withSave ? save : undefined,
  });
  const panel = host.all("details")[0] as Control;
  const toggle = (open: boolean) => {
    panel.open = open;
    changed([
      {
        target: panel as unknown as Node,
        attributeName: "open",
        oldValue: open ? null : "",
      },
    ]);
  };
  return {
    panel,
    body,
    node,
    seek,
    save,
    stop,
    marks,
    current,
    toggle,
    changed,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("keeps a completed summary and its marks within the article's lifetime", async () => {
  rank.mockResolvedValue(Uint32Array.of(2, 7));
  const v = setup();
  v.toggle(true);
  await vi.waitFor(() => {
    expect(v.panel.text).toContain("Snow.");
  });
  v.panel.button(paintLabel).click();
  expect(v.marks.has(markName)).toBe(true);
  v.toggle(false);
  v.toggle(true);
  expect(rank).toHaveBeenCalledOnce();
  v.panel.button(paintLabel).click();
  expect(v.marks.size).toBe(0);
  v.panel.button(paintLabel).click();
  const newer = {} as Highlight;
  v.marks.set(markName, newer);
  v.panel.button("Jump to sentence").click();
  expect(v.seek).toHaveBeenCalledExactlyOnceWith(2);
  expect(v.body.scrollIntoView).toHaveBeenCalledOnce();
  v.stop();
  expect(v.marks.get(markName)).toBe(newer);
  expect(v.panel.isConnected).toBe(false);
});

it("rejects stale edits, settles errors locally and clears on original node replacement", async () => {
  rank.mockResolvedValue(Uint32Array.of(2, 7));
  const v = setup();
  v.toggle(true);
  await vi.waitFor(() => {
    expect(v.panel.text).toContain("Snow.");
  });
  const button = v.panel.button("Highlight");
  v.save.mockRejectedValueOnce(Error("private"));
  button.click();
  button.click();
  expect(v.save).toHaveBeenCalledExactlyOnceWith(
    { start: 2, end: 7, quote: "Snow." },
    "highlight",
  );
  await vi.waitFor(() => {
    expect(v.panel.text).toContain("could not be saved");
  });
  v.save.mockResolvedValueOnce("Editor opened");
  v.panel.button("Add note").click();
  await vi.waitFor(() => {
    expect(v.panel.text).toContain("Editor opened");
  });
  v.panel.button(paintLabel).click();
  v.node.remove();
  button.click();
  expect(v.save).toHaveBeenCalledTimes(2);
  v.changed([]);
  expect(v.marks.size).toBe(0);
  expect(v.panel.isConnected).toBe(false);
});

it("aborts a pending worker on close, ignores its late reply and retries failures", async () => {
  let release: ((value: Uint32Array) => void) | undefined;
  rank.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const v = setup(false);
  v.toggle(true);
  v.toggle(false);
  expect(rank.mock.calls[0]?.[2].aborted).toBe(true);
  rank.mockRejectedValueOnce(Error("private"));
  v.toggle(true);
  release?.(Uint32Array.of(2, 7));
  await vi.waitFor(() => {
    expect(v.panel.text).toContain("Retry");
  });
  expect(v.panel.text).not.toContain("Snow.");
  rank.mockResolvedValueOnce(new Uint32Array());
  v.panel.button("Retry").click();
  await vi.waitFor(() => {
    expect(v.panel.text).toContain("No key sentences");
  });
  v.stop();
});

it("offers jumps without paint or saving and restores Escape focus only in a live panel", async () => {
  const v = setup(false);
  vi.stubGlobal("Highlight", undefined);
  rank.mockResolvedValue(Uint32Array.of(2, 7));
  v.toggle(true);
  await vi.waitFor(() => {
    expect(v.panel.text).toContain("Snow.");
  });
  expect(v.panel.all("button").map((el) => el.textContent)).toEqual([
    "Jump to sentence",
  ]);
  const key = { key: "Escape", isComposing: true, preventDefault: vi.fn() };
  v.panel.onkeydown?.(key as unknown as KeyboardEvent);
  expect(v.panel.open).toBe(true);
  key.isComposing = false;
  v.panel.onkeydown?.(key as unknown as KeyboardEvent);
  expect(document.activeElement).toBe(v.panel.all("summary")[0]);
  expect(v.panel.open).toBe(false);
  v.current.mockImplementation(() => {
    throw Error("retired");
  });
  v.changed([]);
  expect(v.panel.isConnected).toBe(false);
});
