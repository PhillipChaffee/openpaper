import { afterEach, expect, it, vi } from "vitest";
import {
  paintHighlights,
  selectedPassage,
} from "./reading-highlight-selection";

class Plaintext {
  constructor(public data: string) {}
}

const article = "😀 cafe\u0301\n\tשלום cafe\u0301";
const notesName = "openpaper-notes";
const searchName = "openpaper-match";

/** Supply a connected viewport and a reverse selection with a normalized range.
 * @param text - Literal plaintext for the current opening.
 * @returns Endpoint fixtures and native selection probe.
 */
function viewport(text = article) {
  vi.stubGlobal("Text", Plaintext);
  const node = new Plaintext(text);
  const body = { isConnected: true, firstChild: node, childNodes: [node] };
  const range = {
    startContainer: node as object,
    startOffset: 0,
    endContainer: node as object,
    endOffset: text.length,
    collapsed: false,
  };
  const selection = {
    rangeCount: 1,
    getRangeAt: vi.fn(() => range),
    anchorNode: node,
    anchorOffset: text.length,
    focusNode: node,
    focusOffset: 0,
    toString: vi.fn(() => "normalized text"),
  };
  const read = (canonical = text) =>
    selectedPassage(
      body as unknown as HTMLElement,
      canonical,
      selection as unknown as Selection,
    );
  return { body, node, range, selection, read };
}

class Mark {
  priority = 0;
  ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}

/** Install a native registry probe and preserve each exact range.
 * @returns Browser globals, navigation and an active search mark.
 */
function painting() {
  const registry = new Map<string, Mark>();
  const search = new Mark({} as Range);
  registry.set(searchName, search);
  vi.stubGlobal("CSS", { highlights: registry });
  vi.stubGlobal("Highlight", Mark);
  const span = vi.fn(
    (start: number, end: number) => ({ start, end }) as unknown as Range,
  );
  return { registry, search, navigation: { span } };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("preserves a reverse range with emoji, combining text, literal whitespace, and RTL", () => {
  const view = viewport();
  view.range.endOffset = 14;
  expect(view.read()).toEqual({
    start: 0,
    end: 13,
    quote: "😀 cafe\u0301\n\tשלום",
  });
  expect(view.selection.getRangeAt).toHaveBeenCalledWith(0);
  expect(view.selection.toString).not.toHaveBeenCalled();
  expect(view.body.firstChild.data).toBe(article);
});

it("uses the exact second repeated occurrence and preserves combining marks", () => {
  const view = viewport();
  view.range.startOffset = 15;
  expect(view.read()).toEqual({ start: 14, end: 19, quote: "cafe\u0301" });
});

it.each([
  [true, true],
  [true, false],
  [false, true],
])("accepts normalized field boundaries (%s, %s)", (outerStart, outerEnd) => {
  const view = viewport("😀x");
  if (outerStart) view.range.startContainer = view.body;
  if (outerEnd) {
    view.range.endContainer = view.body;
    view.range.endOffset = 1;
  }
  expect(view.read()).toEqual({ start: 0, end: 2, quote: "😀x" });
});

it("rejects stale, detached, noncanonical fields and absent selection", () => {
  const view = viewport("current text");
  expect(view.read("previous text")).toBeUndefined();
  expect(
    selectedPassage(view.body as unknown as HTMLElement, "current text", null),
  ).toBeUndefined();
  view.body.isConnected = false;
  expect(view.read()).toBeUndefined();
  view.body.isConnected = true;
  view.body.childNodes.push(new Plaintext("extra"));
  expect(view.read()).toBeUndefined();
  view.body.childNodes.pop();
  view.body.firstChild = {} as Plaintext;
  expect(view.read()).toBeUndefined();
});

it("rejects multi-range, collapsed, cross-field, stale node and browser exceptions", () => {
  const view = viewport();
  view.selection.rangeCount = 2;
  expect(view.read()).toBeUndefined();
  view.selection.rangeCount = 0;
  expect(view.read()).toBeUndefined();
  view.selection.rangeCount = 1;
  view.range.collapsed = true;
  expect(view.read()).toBeUndefined();
  view.range.collapsed = false;
  view.range.startContainer = new Plaintext(article);
  expect(view.read()).toBeUndefined();
  view.range.startContainer = view.node;
  view.range.endContainer = {};
  expect(view.read()).toBeUndefined();
  view.selection.getRangeAt.mockImplementationOnce(() => {
    throw Error("Unavailable selection");
  });
  expect(view.read()).toBeUndefined();
});

it.each([
  [-1, 3],
  [0, 4],
  [0.5, 3],
  [0, Number.NaN],
  [2, 0],
  [2, 2],
  [1, 3],
  [0, 1],
])("rejects malformed or split-surrogate endpoints (%s, %s)", (start, end) => {
  const view = viewport("😀x");
  view.range.startOffset = start;
  view.range.endOffset = end;
  expect(view.read()).toBeUndefined();
});

it("rejects illegal field offsets and equivalent collapsed field boundaries", () => {
  const view = viewport("😀x");
  view.range.startContainer = view.body;
  view.range.startOffset = 2;
  expect(view.read()).toBeUndefined();
  view.range.startOffset = 1;
  expect(view.read()).toBeUndefined();
  view.range.startOffset = 0;
  view.range.endOffset = 0;
  expect(view.read()).toBeUndefined();
});

it.each([" \n\t\u00a0\u0085", "\ud800x", "x\udc00"])(
  "rejects whitespace-only or malformed UTF-16",
  (text) => {
    const view = viewport(text);
    expect(view.read()).toBeUndefined();
  },
);

it("paints overlapping exact ranges without disturbing search, then retires its own mark", () => {
  const { registry, search, navigation } = painting();
  const cleanup = paintHighlights(navigation, [
    { start: 2, end: 7 },
    { start: 4, end: 9 },
    { start: 2, end: 7 },
  ]);
  expect(navigation.span.mock.calls).toEqual([
    [2, 7],
    [4, 9],
    [2, 7],
  ]);
  expect(registry.get(notesName)?.ranges).toEqual([
    { start: 2, end: 7 },
    { start: 4, end: 9 },
    { start: 2, end: 7 },
  ]);
  expect(registry.get(searchName)).toBe(search);
  expect(registry.get(notesName)?.priority).toBeLessThan(search.priority);
  cleanup();
  cleanup();
  expect(registry.has(notesName)).toBe(false);
  expect(registry.get(searchName)).toBe(search);
});

it("does not remove a newer opening's mark from either a retained or replaced registry", () => {
  const { registry, navigation } = painting();
  const old = paintHighlights(navigation, [{ start: 0, end: 2 }]);
  const fresh = paintHighlights(navigation, [{ start: 3, end: 4 }]);
  const mark = registry.get(notesName);
  old();
  expect(registry.get(notesName)).toBe(mark);
  const secondRegistry = new Map<string, Mark>();
  vi.stubGlobal("CSS", { highlights: secondRegistry });
  const latest = paintHighlights(navigation, [{ start: 5, end: 7 }]);
  const replacement = secondRegistry.get(notesName);
  fresh();
  expect(registry.has(notesName)).toBe(false);
  expect(secondRegistry.get(notesName)).toBe(replacement);
  latest();
  expect(secondRegistry.has(notesName)).toBe(false);
});

it.each(["Highlight", "CSS", "registry"])(
  "safely falls back if %s is unavailable",
  (feature) => {
    const { registry, navigation } = painting();
    if (feature === "registry") vi.stubGlobal("CSS", {});
    else vi.stubGlobal(feature, undefined);
    paintHighlights(navigation, [{ start: 0, end: 1 }])();
    expect(navigation.span).not.toHaveBeenCalled();
    expect(registry.has(notesName)).toBe(false);
  },
);

it("draws nothing for empty input", () => {
  const { registry, search, navigation } = painting();
  paintHighlights(navigation, [])();
  expect(navigation.span).not.toHaveBeenCalled();
  expect(registry.size).toBe(1);
  expect(registry.get(searchName)).toBe(search);
});

it("falls back safely if range creation, construction, registration or teardown throws", () => {
  const { registry, navigation } = painting();
  const fail = () => {
    throw Error("Unavailable highlight");
  };
  navigation.span.mockImplementationOnce(fail);
  const ranges = [{ start: 0, end: 1 }];
  paintHighlights(navigation, ranges)();
  expect(registry.has(notesName)).toBe(false);
  vi.stubGlobal(
    "Highlight",
    class extends Mark {
      constructor() {
        super();
        fail();
      }
    },
  );
  paintHighlights(navigation, ranges)();
  expect(registry.has(notesName)).toBe(false);
  vi.stubGlobal("Highlight", Mark);
  const set = vi.spyOn(registry, "set").mockImplementationOnce(fail);
  paintHighlights(navigation, ranges)();
  expect(registry.has(notesName)).toBe(false);
  set.mockRestore();
  const cleanup = paintHighlights(navigation, ranges);
  const get = vi.spyOn(registry, "get").mockImplementationOnce(fail);
  expect(cleanup).not.toThrow();
  get.mockRestore();
  const remove = vi.spyOn(registry, "delete").mockImplementationOnce(fail);
  expect(cleanup).not.toThrow();
  remove.mockRestore();
  expect(cleanup).not.toThrow();
  expect(registry.has(notesName)).toBe(false);
});
