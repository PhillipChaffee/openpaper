import { expect, it } from "vitest";
import { savedReader } from "./saved-page-view-fixture";
import { showSavedPage } from "./saved-page-view";

const host = "journal.example";
const source = "https://" + host + "/article?private=query#details";
const quote = "مرحبا 😀\nעם";
const before = "  " + quote + "\r\n\t<img src=x>";
const after = "  &amp;\n";
const page = Object.freeze({
  title: "<b>دراسة</b>",
  url: source,
  text: before + quote + after,
  selection: Object.freeze({
    start: before.length,
    end: before.length + quote.length,
  }),
});

it("opens at the second exact UTF-16 occurrence and keeps every surrounding character literal", () => {
  const { doc, ui } = savedReader();
  showSavedPage(doc, page);
  const [prefix, mark, suffix] = ui.text.nodes;
  expect(prefix).toBe(before);
  expect(suffix).toBe(after);
  if (!mark || typeof mark === "string") throw Error("Missing passage mark");
  expect(mark.tag).toBe("mark");
  expect(mark.tabIndex).toBe(-1);
  expect(mark.textContent).toBe(quote);
  expect(mark.focus).toHaveBeenCalledTimes(1);
  expect(mark.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
  expect(ui.text.textContent).toBe(page.text);
  expect(ui.title.textContent).toBe(page.title);
  expect(ui.source.textContent).toBe(host);
  expect(doc.title).toBe("Saved copy · Openpaper");
  expect(ui.status.textContent).toBe("Saved on this device");
  expect(ui.jump.hidden).toBe(false);
  expect(ui.jump.click().preventDefault).toHaveBeenCalled();
  expect(mark.focus).toHaveBeenCalledTimes(2);
  expect(ui.start.click().preventDefault).toHaveBeenCalled();
  expect(ui.title.focus).toHaveBeenCalledTimes(1);
});

it("restores the beginning of a replacement page without retaining the previous passage action", () => {
  const { doc, ui } = savedReader();
  showSavedPage(doc, page);
  const replacement = {
    ...page,
    title: null,
    text: "  a\n\n b  ",
    selection: null,
  };
  showSavedPage(doc, replacement);
  showSavedPage(doc, replacement);
  expect(ui.title.textContent).toBe(host);
  expect(ui.text.nodes).toEqual([replacement.text]);
  expect(ui.jump.hidden).toBe(true);
  expect(ui.jump.onclick).toBeNull();
  expect(ui.title.focus).toHaveBeenCalled();
  expect(ui.article.hidden).toBe(false);
});

it.each([
  null,
  { ...page, selection: { start: 0, end: page.text.length + 1 } },
  { ...page, selection: { start: 1, end: 1 } },
  { ...page, selection: { start: -1, end: 1 } },
  { ...page, selection: { start: 0.5, end: 1 } },
  { ...page, url: "javascript:alert(0)" },
  { ...page, url: "broken URL" },
])(
  "clears the previous article, passage and actions when the saved copy becomes unavailable",
  (unavailable) => {
    const { doc, ui } = savedReader();
    showSavedPage(doc, page);
    showSavedPage(doc, unavailable);
    expect(ui.article.hidden).toBe(true);
    expect(ui.jump.hidden).toBe(true);
    expect(ui.title.textContent).toBe("");
    expect(ui.source.textContent).toBe("");
    expect(ui.text.nodes).toEqual([]);
    expect(ui.jump.onclick).toBeNull();
    expect(ui.start.onclick).toBeNull();
    expect(ui.status.textContent).toMatch(
      /unavailable.*could not be verified/i,
    );
    expect(ui.status.textContent).toContain("another saved page");
    expect(ui.status.textContent).toContain("save the original article again");
    expect(ui.status.focus).toHaveBeenCalledOnce();
    showSavedPage(doc, page);
    expect(ui.article.hidden).toBe(false);
    expect(ui.text.textContent).toBe(page.text);
  },
);
