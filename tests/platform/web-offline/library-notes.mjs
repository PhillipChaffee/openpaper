import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

function notes(page) {
  const nav = page.locator(".folio-nav");
  const entry = nav.getByRole("button", { name: "Notes", exact: true });
  const shelf = page.locator(".folio-notes");
  const form = shelf.getByRole("search", { name: "Local notes", exact: true });
  return {
    entry,
    shelf,
    form,
    field: form.getByRole("searchbox", { name: "Search local notes" }),
    status: shelf.locator(".folio-notes-status"),
    groups: shelf.locator(".folio-notes-article"),
    openers: shelf.locator(".folio-note-open"),
    body: page.locator(".article-text"),
    back: page.getByRole("button", { name: /Back to articles/u }),
  };
}

async function openShelf(view) {
  await expect(view.entry).toBeVisible({ timeout: 5000 });
  await expect(view.entry).toHaveAttribute("data-shelf", "notes");
  await expect(view.entry).toBeInViewport();
  await view.entry.click();
  await expect(view.shelf).toBeVisible();
  await expect(view.entry).toHaveAttribute("aria-pressed", "true");
  await expect(view.shelf).toContainText(
    "Highlights and notes are saved on this device.",
  );
}

async function search(view, query, status, count) {
  await view.field.fill(query);
  await view.form.getByRole("button", { name: "Search", exact: true }).click();
  await expect(view.status).toHaveText(status);
  await expect(view.openers).toHaveCount(count);
}

export async function visiblePassage(body, offset) {
  return body.evaluate((node, offset) => {
    const range = document.createRange();
    range.setStart(node.firstChild, offset);
    range.setEnd(node.firstChild, offset + 1);
    const frame = node.getBoundingClientRect();
    const rect = range.getBoundingClientRect();
    return (
      rect.bottom > Math.max(0, frame.top) &&
      rect.top < Math.min(innerHeight, frame.bottom)
    );
  }, offset);
}

async function exactArticle(view, article, passage, later) {
  await expect(view.body).toBeVisible();
  assert.equal(await view.body.textContent(), article.text);
  const first = article.text.indexOf(passage);
  const last = article.text.lastIndexOf(passage);
  assert.ok(first >= 0 && last > first, "Fixture contains repeated passages");
  await expect
    .poll(() => visiblePassage(view.body, later ? last : first))
    .toBe(true);
  await expect
    .poll(() => visiblePassage(view.body, later ? first : last))
    .toBe(false);
}

async function openAndReturn(view, article, passage, query) {
  await expect(view.openers).toHaveCount(1);
  const opener = view.openers.first();
  await expect(opener).toHaveAccessibleName("Open passage: " + passage);
  await opener.click();
  await expect(view.body).toBeFocused();
  await exactArticle(view, article, passage, true);
  await view.back.click();
  await expect(view.shelf).toBeVisible();
  await expect(view.field).toHaveValue(query);
  await expect(view.status).toHaveText("Passage 1.");
  await expect(opener).toBeFocused();
  await expect(opener).toBeEnabled();
}

async function checkLocalSearch(page, run) {
  const origin = new URL(page.url()).origin;
  const unexpected = [];
  const observe = (request) => {
    const url = new URL(request.url());
    // A fresh dedicated worker may load packaged modules and Wasm.
    if (
      url.origin !== origin ||
      !/^\/[a-z0-9_-]+\.(?:js|wasm|woff2)$/u.test(url.pathname) ||
      url.search ||
      request.method() !== "GET" ||
      request.postData() !== null
    )
      unexpected.push(request.method() + " " + url.pathname);
  };
  page.context().on("request", observe);
  try {
    await run();
    assert.deepEqual(unexpected, [], "Notes search and opening stay local");
  } finally {
    page.context().off("request", observe);
  }
}

export async function checkLibraryNotesOnline(
  page,
  article,
  fixture,
  openArticle,
) {
  const view = notes(page);
  const { passage, note, draft } = fixture;
  await checkLocalSearch(page, async () => {
    await view.back.click();
    await openShelf(view);
    await expect(view.status).toHaveText("Passages 1–2.");
    await expect(view.groups).toHaveCount(1);
    await expect(view.groups.getByRole("heading")).toHaveText(article.title);
    await expect(view.groups.locator("blockquote")).toHaveText([
      passage,
      passage,
    ]);
    await expect(view.groups.locator("p")).toHaveText(note);
    await expect(view.groups.locator("strong")).toHaveCount(0);
    await expect(view.openers).toHaveCount(2);

    await page.setViewportSize({ width: 1280, height: 844 });
    await expect(view.entry).toBeInViewport();
    await expect(view.entry).toHaveAttribute("aria-pressed", "true");
    await search(view, '"above café"', "Passages 1–2.", 2);
    await search(view, draft, "No matching notes.", 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await search(view, '"At dusk"', "Passage 1.", 1);
    await expect(view.groups.locator("p")).toHaveText(note);
    await openAndReturn(view, article, passage, '"At dusk"');
    // Opening the ordinary row still resumes the earlier reading position.
    await page.locator('[data-shelf="inbox"]').click();
    await openArticle();
    await exactArticle(view, article, passage, false);
    await expect
      .poll(() => view.body.evaluate((node) => node.scrollTop))
      .toBeGreaterThan(0);
  });
}

export async function checkLibraryNotesOffline(page, article, fixture) {
  const view = notes(page);
  const { passage, revised } = fixture;
  await checkLocalSearch(page, async () => {
    await openShelf(view);
    await expect(view.status).toHaveText("Passage 1.");
    await expect(view.groups.locator("p")).toHaveText(revised);
    await search(view, '"At dusk"', "No matching notes.", 0);
    await search(view, '"Listen for the tide"', "Passage 1.", 1);
    await openAndReturn(view, article, passage, '"Listen for the tide"');
    await view.form.getByRole("button", { name: "Clear", exact: true }).click();
    await expect(view.field).toHaveValue("");
    await expect(view.field).toBeFocused();
    await expect(view.status).toHaveText("Passage 1.");
    await openAndReturn(view, article, passage, "");
  });
  console.log(
    "Local Notes shelf: verified quote and note search, repeated-passage opening, Back, and offline changes.",
  );
}
