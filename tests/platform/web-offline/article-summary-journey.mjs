import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";
import { visiblePassage } from "./library-notes.mjs";

const repeated = "A gentle wind crosses the meadow by the sea.";
const distinct = "Literal <b>markup</b> & accents cafe\u0301.";
const note = "Summary note on the original sentence.";
const draft = "Discard this fresh summary note.";
const temporaryMark = "openpaper-summary";
const savedMark = "openpaper-notes";

function button(root, name) {
  return root.getByRole("button", { name, exact: true });
}

function sourceRange(text, quote, start = text.indexOf(quote)) {
  assert.ok(start >= 0, `The fixture contains ${quote}`);
  return { start, end: start + quote.length, text: quote, original: true };
}

async function painted(body, name, expected) {
  await expect
    .poll(() =>
      body.evaluate(
        (node, name) =>
          Array.from(CSS.highlights.get(name) ?? [], (range) => ({
            start: range.startOffset,
            end: range.endOffset,
            text: range.toString(),
            original:
              range.startContainer === node.firstChild &&
              range.endContainer === node.firstChild,
          })).sort((a, b) => a.start - b.start),
        name,
      ),
    )
    .toEqual([...expected].sort((a, b) => a.start - b.start));
}

async function open(panel, trigger) {
  if (!(await panel.evaluate((node) => node.open))) await trigger.click();
}

async function reopenOffline(page, openArticle) {
  const reloaded = await page.reload();
  assert.ok(
    reloaded.fromServiceWorker(),
    "Summary changes survive offline navigation",
  );
  await expect(page.locator("#session-status")).toContainText(
    "Offline saved account",
  );
  await openArticle();
}

export async function checkSummaryOffline(
  page,
  article,
  openArticle,
  previous,
) {
  const body = page.locator(".article-text");
  const summary = page.locator(".article-summary");
  const trigger = summary.locator(":scope > summary");
  const highlights = page.locator(".article-highlights");
  const disclosure = highlights.locator(":scope > summary");
  const rows = highlights.getByRole("listitem");
  const editor = highlights.getByRole("textbox", { name: "Note", exact: true });
  const row = (panel, quote) =>
    panel.getByRole("listitem").filter({
      has: page.getByText(quote, { exact: true }),
    });
  const repeatedRange = sourceRange(article.text, repeated);
  const distinctRange = sourceRange(article.text, distinct);
  const previousRange = sourceRange(
    article.text,
    previous.quote,
    article.text.lastIndexOf(previous.quote),
  );
  const last = article.text.lastIndexOf(repeated);
  assert.ok(last > repeatedRange.start, "The fixture repeats the sentence");
  assert.ok(
    repeatedRange.start >
      Array.from(article.text.slice(0, repeatedRange.start)).length,
    "Supplementary Unicode characters precede the first sentence",
  );

  await expect(
    trigger,
    "Summary opens on a downloaded article offline",
  ).toBeVisible();
  await expect(trigger).toHaveAccessibleName("Summary");
  await open(highlights, disclosure);
  await expect(rows).toHaveCount(1);
  const previousRow = row(highlights, previous.quote);
  await expect(previousRow.locator(".article-highlight-note")).toHaveText(
    previous.note,
  );
  await open(summary, trigger);
  const repeatedRow = row(summary, repeated);
  const distinctRow = row(summary, distinct);
  await expect(repeatedRow).toHaveCount(1);
  await expect(distinctRow).toHaveCount(1);
  await expect(repeatedRow.locator("blockquote")).toHaveText(repeated);
  const quotes = await summary.locator("blockquote").allTextContents();
  assert.equal(
    new Set(quotes).size,
    quotes.length,
    "Summary quotes are distinct",
  );
  const marks = button(summary, "Show in article");
  const before = await body.evaluate((node) => node.scrollTop);
  await marks.click();
  await expect(marks).toHaveAttribute("aria-pressed", "true");
  await painted(
    body,
    temporaryMark,
    quotes.map((quote) => sourceRange(article.text, quote)),
  );
  await painted(body, savedMark, [previousRange]);
  await expect(rows).toHaveCount(1);
  assert.equal(await body.evaluate((node) => node.scrollTop), before);
  await marks.click();
  await expect(marks).toHaveAttribute("aria-pressed", "false");
  await painted(body, temporaryMark, []);
  await painted(body, savedMark, [previousRange]);

  const jump = button(repeatedRow, "Jump to sentence");
  await jump.focus();
  await page.keyboard.press("Enter");
  await expect(summary).not.toHaveAttribute("open");
  await expect(body).toBeFocused();
  await expect.poll(() => visiblePassage(body, repeatedRange.start)).toBe(true);
  await expect.poll(() => visiblePassage(body, last)).toBe(false);

  await open(summary, trigger);
  await button(repeatedRow, "Add note").click();
  await expect(editor).toBeFocused();
  await editor.fill(draft);
  await button(highlights, "Cancel").click();
  await expect(editor).toHaveCount(0);
  await reopenOffline(page, openArticle);
  await open(highlights, disclosure);
  await expect(rows).toHaveCount(1);
  await expect(previousRow.locator(".article-highlight-note")).toHaveText(
    previous.note,
  );
  await painted(body, savedMark, [previousRange]);

  await open(summary, trigger);
  await button(repeatedRow, "Add note").click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("");
  await editor.fill(note);
  await button(highlights, "Save note").click();
  const noted = row(highlights, repeated);
  await expect(noted.locator(".article-highlight-note")).toHaveText(note);
  await painted(body, savedMark, [previousRange, repeatedRange]);

  await open(summary, trigger);
  await button(distinctRow, "Highlight").click();
  await expect(rows).toHaveCount(3);
  await painted(body, savedMark, [previousRange, repeatedRange, distinctRange]);

  await reopenOffline(page, openArticle);
  await open(highlights, disclosure);
  await expect(rows).toHaveCount(3);
  await expect(previousRow.locator(".article-highlight-note")).toHaveText(
    previous.note,
  );
  await expect(noted.locator(".article-highlight-note")).toHaveText(note);
  const highlighted = row(highlights, distinct);
  await expect(highlighted.locator("blockquote")).toHaveText(distinct);
  await expect(highlighted.locator(".article-highlight-note")).toHaveCount(0);
  await painted(body, savedMark, [previousRange, repeatedRange, distinctRange]);
  await painted(body, temporaryMark, []);
  assert.equal(await body.textContent(), article.text);
  assert.ok(
    await body.evaluate(
      (node) =>
        node.childNodes.length === 1 &&
        node.firstChild.nodeType === Node.TEXT_NODE,
    ),
  );

  for (const added of [noted, highlighted]) {
    await button(added, "Remove highlight").click();
    await button(highlights, "Confirm removal").click();
    await expect(added).toHaveCount(0);
  }
  await expect(rows).toHaveCount(1);
  await painted(body, savedMark, [previousRange]);
  console.log(
    "Local Summary: verified offline source ranges, temporary marks, keyboard navigation, cancellation, saved annotations, reload and cleanup.",
  );
}
