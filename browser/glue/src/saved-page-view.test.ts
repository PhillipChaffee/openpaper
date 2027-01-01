import { expect, it, vi } from "vitest";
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

const texts = ["\t<a>start\r\n", page.text, "😀\nend  "];
type LongPage = Required<NonNullable<Parameters<typeof showSavedPage>[1]>>;

/** Model a verified three-part copy with one optional passage.
 * @param passage - Part containing the selection.
 * @returns The page at a requested part index.
 */
function longCopy(passage: number | null = 1) {
  const part = (index: number): LongPage => {
    const text = texts[index];
    if (text === undefined) throw Error("Unexpected part index");
    return {
      ...page,
      text,
      selection: index === passage ? page.selection : null,
      parts: {
        index,
        count: texts.length,
        passage,
        open: (i) => Promise.resolve(part(i)),
      },
    };
  };
  return part;
}

it("moves between literal parts, starts at the beginning and jumps back to the exact passage", async () => {
  const { doc, ui } = savedReader();
  const part = longCopy();
  showSavedPage(doc, part(1));
  expect(ui.part.textContent).toBe("Part 2 of 3");
  const initial = ui.text.nodes[1];
  if (!initial || typeof initial === "string")
    throw Error("Expected initial passage");
  expect(initial.focus).toHaveBeenCalledOnce();
  expect(ui.part.hidden).toBe(false);
  expect(ui.previous.hidden).toBe(false);
  expect(ui.next.hidden).toBe(false);
  expect(ui.next.click().preventDefault).toHaveBeenCalled();
  await Promise.resolve();
  expect(ui.text.nodes).toEqual([texts[2]]);
  expect(ui.next.hidden).toBe(true);
  expect(ui.title.focus).toHaveBeenCalledOnce();
  expect(ui.jump.hidden).toBe(false);
  ui.previous.click();
  await Promise.resolve();
  const mark = ui.text.nodes[1];
  if (!mark || typeof mark === "string")
    throw Error("Expected exact selection");
  expect(mark.focus).not.toHaveBeenCalled();
  expect(ui.title.focus).toHaveBeenCalledTimes(2);
  ui.start.click();
  await Promise.resolve();
  expect(ui.text.nodes).toEqual([texts[0]]);
  expect(ui.previous.hidden).toBe(true);
  ui.jump.click();
  await Promise.resolve();
  const jumped = ui.text.nodes[1];
  if (!jumped || typeof jumped === "string") throw Error("Expected passage");
  expect(jumped.textContent).toBe(quote);
  expect(jumped.focus).toHaveBeenCalledOnce();
});

it("hides the passage action across a long copy without a selection and clears part controls for a short replacement", async () => {
  const { doc, ui } = savedReader();
  showSavedPage(doc, longCopy(null)(0));
  ui.next.click();
  await Promise.resolve();
  expect(ui.part.textContent).toBe("Part 2 of 3");
  expect(ui.jump.hidden).toBe(true);
  expect(ui.jump.onclick).toBeNull();
  showSavedPage(doc, page);
  expect(ui.part.hidden).toBe(true);
  expect(ui.part.textContent).toBe("");
  for (const button of [ui.previous, ui.next]) {
    expect(button.hidden).toBe(true);
    expect(button.onclick).toBeNull();
  }
});

it("clears the whole article and its navigation when a part read rejects", async () => {
  const { doc, ui } = savedReader();
  const copy = longCopy()(1);
  copy.parts.open = () => Promise.reject(new Error("read failed"));
  showSavedPage(doc, copy);
  ui.next.click();
  await Promise.resolve();
  expect(ui.article.hidden).toBe(true);
  expect(ui.status.textContent).toMatch(/unavailable/i);
  expect(
    ui.text.textContent +
      ui.source.textContent +
      ui.title.textContent +
      ui.part.textContent,
  ).toBe("");
  expect(ui.start.onclick).toBeNull();
  expect(ui.jump.hidden).toBe(true);
});

it.each(["start", "jump", "next", "clear", "replace"])(
  "ignores an older result after %s",
  async (action) => {
    const { doc, ui } = savedReader();
    const part = longCopy();
    const copy = part(1);
    let finish!: (result: typeof copy) => void;
    copy.parts.open = (index) =>
      index === 0
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve(part(index));
    const onRender = vi.fn();
    showSavedPage(doc, copy, { onRender });
    const mark = ui.text.nodes[1];
    if (!mark || typeof mark === "string") throw Error("Expected passage");
    ui.previous.click();
    expect(onRender).toHaveBeenLastCalledWith(false);
    if (action === "start") {
      copy.parts.open = () => Promise.resolve(part(0));
      ui.start.click();
    } else if (action === "jump") ui.jump.click();
    else if (action === "next") ui.next.click();
    else showSavedPage(doc, action === "clear" ? null : page);
    await Promise.resolve();
    expect(onRender).toHaveBeenLastCalledWith(action === "jump");
    const latest = ui.text.nodes;
    const renders = onRender.mock.calls.length;
    finish(part(0));
    await Promise.resolve();
    expect(ui.text.nodes).toBe(latest);
    expect(onRender).toHaveBeenCalledTimes(renders);
    expect(mark.focus).toHaveBeenCalledTimes(action === "jump" ? 2 : 1);
  },
);

it("exposes native keyboard buttons with accessible names and a part label outside the footer", async () => {
  const { default: html } = await vi.importActual<{ default: string }>(
    "../../extension/saved-page.html?raw",
  );
  const footer = html.slice(html.indexOf("<footer"), html.indexOf("</footer>"));
  expect(footer).toMatch(
    /<button[^>]+id="saved-previous"[^>]*>\s*Previous part\s*<\/button>/,
  );
  expect(footer).toMatch(
    /<button[^>]+id="saved-next"[^>]*>\s*Next part\s*<\/button>/,
  );
  expect(html.slice(0, html.indexOf("<footer"))).toContain('id="saved-part"');
});

it("ignores a late read failure and detached controls after replacing a page", async () => {
  const { doc, ui } = savedReader();
  const copy = longCopy()(1);
  let fail!: (cause: Error) => void;
  const open = vi.fn(
    () =>
      new Promise<typeof copy>((_, reject) => {
        fail = reject;
      }),
  );
  copy.parts.open = open;
  showSavedPage(doc, copy);
  const previous = ui.previous.onclick;
  ui.next.click();
  showSavedPage(doc, page);
  previous?.({ preventDefault: vi.fn() });
  fail(new Error("old part unavailable"));
  await Promise.resolve();
  expect(open).toHaveBeenCalledOnce();
  expect(ui.article.hidden).toBe(false);
  expect(ui.text.textContent).toBe(page.text);
  expect(ui.part.hidden).toBe(true);
});

it.each(["success", "failure"])(
  "ignores part %s after the URL changes before hashchange",
  async (outcome) => {
    const { doc, ui, location } = savedReader();
    const copy = longCopy(null)(0);
    copy.parts.open = () =>
      outcome === "success"
        ? Promise.resolve(longCopy(null)(1))
        : Promise.reject(new Error("old read"));
    showSavedPage(doc, copy);
    ui.next.click();
    location.href += "-changed";
    await Promise.resolve();
    expect(ui.text.textContent).toBe(copy.text);
    expect(ui.title.focus).toHaveBeenCalledOnce();
    expect(ui.status.focus).not.toHaveBeenCalled();
  },
);

it("ignores gestures when the URL has changed before hashchange", () => {
  const { doc, ui, location } = savedReader();
  const copy = longCopy(null)(0);
  const open = vi.fn(copy.parts.open);
  copy.parts.open = open;
  showSavedPage(doc, copy);
  location.href += "-changed";
  ui.start.click();
  ui.next.click();
  expect(ui.title.focus).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
});
