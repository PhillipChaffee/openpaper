import { afterEach, expect, it, vi } from "vitest";
import { readActivePage } from "./extension-page";

afterEach(() => vi.unstubAllGlobals());
it("reads visible prose and maps UTF-16 selections to Unicode scalar offsets", () => {
  const parent = (excluded: boolean, visible = true) => ({
    closest: () => (excluded ? {} : null),
    checkVisibility: () => visible,
  });
  const first = { textContent: "A😀", parentElement: parent(false) };
  const last = { textContent: "BC", parentElement: parent(false) };
  const secret = { textContent: "secret", parentElement: parent(true) };
  let nodes = [
    first,
    secret,
    { textContent: " ", parentElement: parent(false) },
    { textContent: "hidden", parentElement: parent(false, false) },
    last,
  ];
  const selected = {
    startContainer: first,
    startOffset: 1,
    endContainer: last,
    endOffset: 1,
  };
  vi.stubGlobal("window", {
    getSelection: () => ({ rangeCount: 1, getRangeAt: () => selected }),
  });
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.stubGlobal("location", new URL("https://example.org/"));
  vi.stubGlobal("document", {
    title: "   A reading guide   ",
    querySelector: () => null,
    body: {},
    createRange: () => ({
      selectNodeContents: () => {},
      getClientRects: () => [1],
    }),
    createTreeWalker: () => ({ nextNode: () => nodes.shift() }),
  });
  expect(readActivePage()).toEqual({
    title: "A reading guide",
    url: location.href,
    text: "A😀\nBC",
    selections: [{ quote: "😀\nB", range: ["1", "4"] }],
  });
  nodes = [secret];
  vi.stubGlobal("window", { getSelection: () => null });
  expect(readActivePage()).toMatchObject({ selections: [] });
});

it("rejects document-wide editing before traversing text or its selection", () => {
  vi.stubGlobal("document", { designMode: "on" });
  expect(readActivePage).toThrow("Editable document");
});

it.each([
  "html[data-openpaper-reader]",
  "#session-library ~ template#library-controls",
])("refuses a reader identified by %s before reading any content", (marker) => {
  const getSelection = vi.fn();
  const createTreeWalker = vi.fn(() => ({ nextNode: () => null }));
  vi.stubGlobal("location", new URL("https://example.org/"));
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.stubGlobal("window", { getSelection });
  vi.stubGlobal("document", {
    querySelector: (selector: string) =>
      selector.split(", ").includes(marker) ? {} : null,
    title: "Reader",
    createTreeWalker,
  });
  expect(readActivePage()).toBe("reader");
  expect(getSelection).not.toHaveBeenCalled();
  expect(createTreeWalker).not.toHaveBeenCalled();
});
