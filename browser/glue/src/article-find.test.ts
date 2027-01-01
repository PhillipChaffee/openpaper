import { afterEach, expect, it, vi } from "vitest";
import { articleFind } from "./article-find";
import { article_phrase_ranges } from "../../../target/browser-store/openpaper_browser";

vi.mock("../../../target/browser-store/openpaper_browser", () => ({
  article_phrase_ranges: vi.fn(),
}));

const search = vi.mocked(article_phrase_ranges);
const name = "openpaper-match";
const text = "😀 cafe\u0301 | CAFÉ";
const match = "Match 1 of 2";

class Control {
  disabled = false;
  hidden = false;
  open = false;
  value = "";
  textContent = "";
  children: Control[] = [];
  setAttribute = vi.fn();
  scrollIntoView = vi.fn();
  focus = vi.fn();
  onclick: (() => void) | null = null;
  ontoggle: (() => void) | null = null;
  oninput: (() => void) | null = null;
  onkeydown:
    | ((event: {
        key: string;
        isComposing: boolean;
        preventDefault: () => void;
      }) => void)
    | null = null;
  onsubmit: ((event: { preventDefault: () => void }) => void) | null = null;
  append(...children: Control[]) {
    this.children.push(...children);
  }
  child(index: number) {
    const element = this.children[index];
    if (!element) throw Error("Missing control");
    return element;
  }
}
class Mark {
  constructor(public range: Range) {}
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

/** Connect a find panel to a literal body without replacing DOM selections.
 * @param bounds - Match rectangle in browser viewport coordinates.
 * @returns Controls and navigation probes.
 */
function setup(bounds = { top: 0, bottom: 100 }) {
  const scrollBy = vi.fn();
  vi.stubGlobal("window", { scrollBy, innerHeight: 480 });
  const highlights = new Map<string, Mark>();
  vi.stubGlobal("CSS", { highlights });
  vi.stubGlobal("Highlight", Mark);
  vi.stubGlobal("document", { createElement: () => new Control() });
  const find = articleFind();
  const panel = find.panel as unknown as Control;
  const summary = panel.child(0);
  const form = panel.child(1);
  const input = form.child(0).child(0);
  const previous = form.child(2);
  const next = form.child(3);
  const output = form.child(4);
  const seek = vi.fn();
  const span = vi.fn(
    (start: number, end: number) =>
      ({
        getBoundingClientRect: () => bounds,
        toString: () => Array.from(text).slice(start, end).join(""),
      }) as Range,
  );
  expect(panel.hidden).toBe(true);
  const stop = find.bind({ text, seek, span, current: () => 0 });
  const preventDefault = vi.fn();
  const submit = () => form.onsubmit?.({ preventDefault });
  const key = (key: string, isComposing = false) =>
    panel.onkeydown?.({ key, isComposing, preventDefault });
  panel.open = true;
  panel.ontoggle?.();
  return {
    panel,
    summary,
    form,
    input,
    next,
    previous,
    output,
    seek,
    span,
    highlights,
    submit,
    key,
    stop,
    preventDefault,
    scrollBy,
  };
}

it("finds original ranges, wraps in both directions and clears stale hits on edit", () => {
  const view = setup();
  expect(view.panel.hidden).toBe(false);
  expect(view.input.focus).toHaveBeenCalledOnce();
  expect(view.next.disabled).toBe(true);
  view.previous.onclick?.();
  expect(view.seek).not.toHaveBeenCalled();
  search.mockReturnValueOnce(Uint32Array.of(2, 7, 10, 14));
  view.input.value = "cafe";
  view.submit();
  expect(view.preventDefault).toHaveBeenCalledOnce();
  expect(search).toHaveBeenCalledWith(text, "cafe");
  expect(view.output.textContent).toBe(match);
  expect(view.highlights.get(name)?.range.toString()).toBe("cafe\u0301");
  expect(view.next.disabled).toBe(false);
  view.previous.onclick?.();
  expect(view.output.textContent).toBe("Match 2 of 2");
  expect(view.highlights.get(name)?.range.toString()).toBe("CAFÉ");
  view.next.onclick?.();
  expect(view.output.textContent).toBe(match);
  view.submit();
  expect(search).toHaveBeenCalledOnce();
  expect(view.seek.mock.calls).toEqual([[2], [10], [2], [10]]);
  view.input.oninput?.();
  expect(view.output.textContent).toBe("");
  expect(view.highlights.size).toBe(0);
  expect(view.previous.disabled).toBe(true);
  view.stop();
});

it("handles invalid queries, no results and one result without reusing marks", () => {
  const view = setup();
  search
    .mockImplementationOnce(() => {
      throw Error("private");
    })
    .mockReturnValueOnce(new Uint32Array())
    .mockReturnValueOnce(Uint32Array.of(10, 14));
  view.submit();
  expect(view.output.textContent).toContain("1 to 32 words");
  view.submit();
  expect(view.output.textContent).toContain("No matches");
  expect(view.seek).not.toHaveBeenCalled();
  view.submit();
  expect(view.output.textContent).toBe("Match 1 of 1");
  expect(view.previous.disabled).toBe(true);
  expect(view.next.disabled).toBe(true);
  view.stop();
  expect(view.highlights.size).toBe(0);
  expect(view.panel.hidden).toBe(true);
  expect(view.form.onsubmit).toBeNull();
  expect(view.next.onclick).toBeNull();
  expect(view.input.oninput).toBeNull();
});

it("closes on Escape after composition and releases the search query and highlight", () => {
  const view = setup();
  view.input.value = "cafe";
  search.mockReturnValueOnce(Uint32Array.of(2, 7));
  view.submit();
  view.key("Tab");
  view.key("Escape", true);
  expect(view.panel.open).toBe(true);
  view.key("Escape");
  expect(view.panel.open).toBe(false);
  view.key("Escape");
  expect(view.summary.focus).toHaveBeenCalledOnce();
  view.panel.ontoggle?.();
  expect(view.input.value).toBe("");
  expect(view.highlights.size).toBe(0);
  view.stop();
});

it.each([
  [{ top: -10, bottom: 12 }, -10],
  [{ top: 478, bottom: 509 }, 29],
  [{ top: 14, bottom: 1640 }, 14],
] as const)(
  "reveals offscreen text in the outer window at %o",
  (bounds, distance) => {
    const view = setup(bounds);
    search.mockReturnValueOnce(Uint32Array.of(2, 7));
    view.submit();
    expect(view.scrollBy).toHaveBeenCalledWith(0, distance);
    view.stop();
  },
);

it("leaves another panel's newer mark alone during cleanup", () => {
  const view = setup();
  search.mockReturnValueOnce(Uint32Array.of(2, 7));
  view.submit();
  const other = new Mark({} as Range);
  view.highlights.set(name, other);
  view.stop();
  expect(view.highlights.get(name)).toBe(other);
});

it.each(["Highlight", "CSS", "registry"])(
  "falls back to literal matched text when %s is unavailable",
  (feature) => {
    const view = setup();
    if (feature === "registry") vi.stubGlobal("CSS", {});
    else vi.stubGlobal(feature, undefined);
    search.mockReturnValueOnce(Uint32Array.of(2, 7));
    view.submit();
    expect(view.seek).toHaveBeenCalledWith(2);
    expect(view.output.textContent).toBe("Match 1 of 1 · cafe\u0301");
    view.stop();
  },
);

it.each([
  [{ top: 260, bottom: 308 }, 100],
  [{ top: -4, bottom: 40 }, -12],
  [{ top: 80, bottom: 410 }, 72],
] as const)(
  "reveals a wrapped range within the full-screen reader scrollport at %o",
  (bounds, distance) => {
    const view = setup(bounds);
    const scrollBy = vi.fn();
    Object.assign(document, {
      fullscreenElement: {
        contains: (node: unknown) => node === view.panel,
        matches: (selector: string) => selector === ".folio-reader",
        getBoundingClientRect: () => ({ top: 8 }),
        clientTop: 0,
        clientHeight: 200,
        scrollBy,
      },
    });
    search.mockReturnValueOnce(Uint32Array.of(2, 7));
    view.submit();
    expect(scrollBy).toHaveBeenCalledExactlyOnceWith(0, distance);
    expect(view.scrollBy).not.toHaveBeenCalled();
    view.stop();
  },
);

it("leaves an unrelated full-screen element alone when revealing a match", () => {
  const view = setup({ top: 478, bottom: 509 });
  const scrollBy = vi.fn();
  Object.assign(document, {
    fullscreenElement: { matches: () => true, contains: () => false, scrollBy },
  });
  search.mockReturnValueOnce(Uint32Array.of(2, 7));
  view.submit();
  expect(view.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 29);
  expect(scrollBy).not.toHaveBeenCalled();
  view.stop();
});
