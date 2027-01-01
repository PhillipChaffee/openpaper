import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";
import { checkNoteDownloads } from "./highlight-download.mjs";
import { checkSummaryOffline } from "./article-summary-journey.mjs";
import {
  checkLibraryNotesOffline,
  checkLibraryNotesOnline,
  visiblePassage,
} from "./library-notes.mjs";

const passage = "stars 🌠 above cafe\u0301 dunes";
const paragraph = "A gentle wind crosses the meadow by the sea.\n\n";
export const highlightFixture =
  `\n${passage} glimmered.\n\n` +
  paragraph.repeat(18) +
  `雪 😀\n${passage} faded.\n\n` +
  paragraph.repeat(18);
const note = "At dusk <strong>still</strong> & شاطئ\n" + "a".repeat(120);
const revised = "Listen for the tide.\nA second line here.";
const draft = "unsavedsecret";
const mark = "openpaper-notes";

function reader(page) {
  const body = page.locator(".article-text");
  const panel = page.locator(".article-highlights");
  return {
    page,
    body,
    progress: page.locator(".article-progress"),
    panel,
    summary: panel.locator(":scope > summary"),
    rows: panel.getByRole("listitem"),
    add: button(page, "Highlight selection"),
    status: panel.locator(":scope > .article-highlights-status"),
    outcome: page.locator(".article-highlight-context").getByRole("status"),
  };
}

function button(root, name) {
  return root.getByRole("button", { name, exact: true });
}

async function disclosure(view) {
  await expect(view.summary).toHaveAccessibleName("Highlights and notes");
  if (!(await view.panel.evaluate((node) => node.open)))
    await view.summary.click();
  await expect(view.panel).toContainText(
    "Saved on this device in this library.",
  );
  await expect(view.panel.getByRole("list")).toHaveJSProperty("tagName", "OL");
}

async function touchTarget(control) {
  await control.scrollIntoViewIfNeeded();
  await expect(control).toBeInViewport();
  const geometry = await control.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(node);
    const lines = new Set(
      Array.from(text.getClientRects())
        .filter((rect) => rect.width > 0)
        .map((rect) => Math.round(rect.top)),
    );
    return {
      size: box.width >= 44 && box.height >= 44,
      contained: box.left >= 0 && box.right <= innerWidth + 1,
      lines: lines.size,
      hit: node.contains(
        document.elementFromPoint(
          box.left + box.width / 2,
          box.top + box.height / 2,
        ),
      ),
    };
  });
  assert.deepEqual(
    geometry,
    { size: true, contained: true, lines: 1, hit: true },
    `${await control.textContent()} has a legible label and an unobstructed touch target`,
  );
}

async function select(view, offset, backward) {
  await view.body.evaluate(
    (node, { offset, size, backward }) => {
      const text = node.firstChild;
      const range = document.createRange();
      range.setStart(text, offset);
      range.setEnd(text, offset + size);
      node.focus();
      node.scrollTop +=
        range.getBoundingClientRect().top -
        node.getBoundingClientRect().top -
        node.clientHeight / 3;
      node.scrollIntoView({ block: "center" });
      document
        .getSelection()
        .setBaseAndExtent(
          text,
          offset + (backward ? size : 0),
          text,
          offset + (backward ? 0 : size),
        );
    },
    { offset, size: passage.length, backward },
  );
  assert.equal(
    await view.page.evaluate(() => document.getSelection().toString()),
    passage,
  );
  await expect(view.add).toBeVisible();
  await touchTarget(view.add);
}

async function painted(view, offsets) {
  await expect
    .poll(() =>
      view.body.evaluate(
        (node, name) =>
          Array.from(CSS.highlights.get(name) ?? [], (range) => ({
            start: range.startOffset,
            end: range.endOffset,
            text: range.toString(),
            original:
              range.startContainer === node.firstChild &&
              range.endContainer === node.firstChild,
          })).sort((first, second) => first.start - second.start),
        mark,
      ),
    )
    .toEqual(
      offsets.map((start) => ({
        start,
        end: start + passage.length,
        text: passage,
        original: true,
      })),
    );
}

async function readingPosition(view) {
  await expect(view.progress).toHaveText(/^Reading progress: \d+%$/u);
  return {
    scroll: await view.body.evaluate((node) => node.scrollTop),
    progress: await view.progress.textContent(),
  };
}

async function addSelection(view, offset, previous, keyboard) {
  await select(view, offset, keyboard);
  await painted(view, previous);
  const before = await readingPosition(view);
  if (keyboard) {
    await view.page.keyboard.press("Tab");
    await expect(view.add).toBeFocused();
    await view.page.keyboard.press("Enter");
  } else {
    await view.add.click();
  }
  await expect(view.outcome).toBeVisible();
  await expect(view.outcome).toHaveText("Highlight saved on this device.");
  await expect(view.add).toBeHidden();
  await painted(
    view,
    [...previous, offset].sort((first, second) => first - second),
  );
  assert.deepEqual(
    await readingPosition(view),
    before,
    "Adding a highlight leaves the passage in place",
  );
}

async function edit(view, row, action, value) {
  const before = await readingPosition(view);
  await button(row, action).click();
  const editor = view.panel.getByRole("textbox", { name: "Note", exact: true });
  await expect(editor).toBeFocused();
  await editor.fill(value);
  await button(view.panel, "Save note").click();
  await expect(view.status).toHaveText("Changes saved on this device.");
  const saved = row.locator(".article-highlight-note");
  await expect(saved).toBeVisible();
  assert.equal(await saved.textContent(), value);
  await expect(saved).toHaveAttribute("dir", "auto");
  await expect(saved.locator("strong")).toHaveCount(0);
  assert.ok(
    await saved.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    "Long literal note fits its own text area",
  );
  await expect(button(row, "Edit note")).toBeFocused();
  assert.deepEqual(
    await readingPosition(view),
    before,
    "Editing leaves the reading position intact",
  );
}

async function plaintext(view, source) {
  assert.equal(await view.body.textContent(), source.text);
  assert.ok(
    await view.body.evaluate(
      (node) =>
        node.childNodes.length === 1 &&
        node.firstChild.nodeType === Node.TEXT_NODE,
    ),
  );
  assert.ok(
    await view.page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  );
}

async function checkLocalActions(page, run) {
  let requestCount = 0;
  const observe = () => {
    requestCount++;
  };
  page.context().on("request", observe);
  try {
    await run();
    assert.equal(
      requestCount,
      0,
      "Highlight and note actions issue no browser requests",
    );
  } finally {
    page.context().off("request", observe);
  }
}

export async function checkHighlightsOnline(page, article, openArticle) {
  const view = reader(page);
  const first = article.text.indexOf(passage);
  const last = article.text.lastIndexOf(passage);
  await page.setViewportSize({ width: 390, height: 844 });
  await checkLocalActions(page, async () => {
    await disclosure(view);
    await expect(view.panel).toContainText("No highlights yet.");
    await expect(button(view.panel, "Export notes")).toBeHidden();
    await view.summary.click();
    await expect(view.add).toBeHidden();
    await addSelection(view, last, [], true);
    await disclosure(view);
    await expect(view.rows).toHaveCount(1);
    await expect(view.rows.first().locator("blockquote")).toHaveText(passage);
    await edit(view, view.rows.first(), "Add note", note);
    await addSelection(view, first, [last], false);
    await expect(view.rows).toHaveCount(2);
    for (const row of [view.rows.first(), view.rows.last()]) {
      const quote = row.locator("blockquote");
      assert.equal(await quote.textContent(), passage);
      await expect(quote).toHaveAttribute("dir", "auto");
    }
    await expect(
      view.rows.first().locator(".article-highlight-note"),
    ).toHaveCount(0);
    assert.equal(
      await view.rows.last().locator(".article-highlight-note").textContent(),
      note,
    );
    for (const name of ["Jump to passage", "Add note", "Remove highlight"])
      await touchTarget(button(view.rows.first(), name));
    await touchTarget(button(view.rows.last(), "Edit note"));
    await plaintext(view, article);
    await button(view.rows.first(), "Jump to passage").click();
    await expect
      .poll(() => view.body.evaluate((node) => node.scrollTop))
      .toBeGreaterThan(0);
    await button(view.rows.first(), "Add note").click();
    await view.panel
      .getByRole("textbox", { name: "Note", exact: true })
      .fill(draft);
  });
  await checkLibraryNotesOnline(
    page,
    article,
    { passage, note, draft },
    openArticle,
  );
}

export async function checkHighlightsOffline(page, article, openArticle) {
  const view = reader(page);
  const first = article.text.indexOf(passage);
  const last = article.text.lastIndexOf(passage);
  await checkLocalActions(page, async () => {
    await painted(view, [first, last]);
    await disclosure(view);
    await expect(view.rows).toHaveCount(2);
    assert.equal(
      await view.rows.last().locator(".article-highlight-note").textContent(),
      note,
    );
    await edit(view, view.rows.last(), "Edit note", revised);
    await button(view.rows.last(), "Jump to passage").click();
    await expect(view.body).toBeFocused();
    await expect.poll(() => visiblePassage(view.body, last)).toBe(true);
    await expect.poll(() => visiblePassage(view.body, first)).toBe(false);
    const before = await readingPosition(view);
    await button(view.rows.first(), "Remove highlight").click();
    await expect(button(view.panel, "Confirm removal")).toBeFocused();
    await button(view.panel, "Cancel").click();
    await expect(view.rows).toHaveCount(2);
    await expect(button(view.rows.first(), "Remove highlight")).toBeFocused();
    await painted(view, [first, last]);
    await button(view.rows.first(), "Remove highlight").click();
    await button(view.panel, "Confirm removal").click();
    await expect(view.status).toHaveText("Changes saved on this device.");
    await expect(view.rows).toHaveCount(1);
    await painted(view, [last]);
    assert.deepEqual(
      await readingPosition(view),
      before,
      "Removing a highlight leaves the reading position intact",
    );
    await plaintext(view, article);
  });
  const reopened = await page.reload();
  assert.ok(
    reopened.fromServiceWorker(),
    "Notes changes persisted through another offline navigation",
  );
  await expect(page.locator("#session-status")).toContainText(
    "Offline saved account",
  );
  await openArticle();
  await checkSummaryOffline(page, article, openArticle, {
    quote: passage,
    note: revised,
  });
  await checkLocalActions(page, async () => {
    await painted(view, [last]);
    await disclosure(view);
    await expect(view.rows).toHaveCount(1);
    assert.equal(
      await view.rows.first().locator(".article-highlight-note").textContent(),
      revised,
    );
    await checkNoteDownloads(view, article, passage, last, revised);
    await select(view, first, false);
    await page.getByRole("button", { name: /Back to articles/u }).click();
    await expect(view.body).toHaveCount(0);
    await expect(view.panel).toHaveCount(0);
    await expect(page.locator(".highlight-download")).toHaveCount(0);
    await expect(view.add).toHaveCount(0);
    await expect
      .poll(() => page.evaluate((name) => CSS.highlights.has(name), mark))
      .toBe(false);
  });
  await checkLibraryNotesOffline(page, article, { passage, revised });
  console.log(
    "Local highlights: verified native Unicode selections, narrow touch targets, offline notes, navigation, removal and cleanup.",
  );
}
