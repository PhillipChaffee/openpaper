import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

async function submit(search, query) {
  await search.fill(query);
  await search.press("Enter");
}

async function checkInvalidNotice(shelf) {
  const notice = shelf
    .getByRole("status")
    .filter({ hasText: "Invalid search" });
  await expect(notice).toContainText('title:"summer reading"');
  await expect(notice).toContainText("32 terms and 1,024 UTF-8 bytes");
  await expect(notice).toBeVisible();
  await notice.scrollIntoViewIfNeeded();
  await expect(notice).toBeInViewport({ ratio: 1 });
  const readable = await notice.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const box = element.getBoundingClientRect();
    return (
      getComputedStyle(element).clipPath === "none" &&
      [...range.getClientRects()].every(
        (line) =>
          line.width > 0 &&
          line.left >= box.left - 1 &&
          line.right <= box.right + 1 &&
          line.top >= box.top - 1 &&
          line.bottom <= box.bottom + 1,
      ) &&
      document.documentElement.scrollWidth === window.innerWidth
    );
  });
  assert.ok(readable, "Every line of the invalid-search guidance fits");
}

export async function checkFieldSearch(
  page,
  search,
  titles,
  exampleDomainTitles,
  notebook,
  compact,
) {
  const shelf = page.locator("#offline-articles");
  const status = shelf.getByRole("status");
  const noMatches = status.filter({ hasText: "No matching offline articles." });
  await submit(search, "domain:example.invalid");
  await expect(titles).toHaveText(exampleDomainTitles);
  await submit(search, "domain:xample.invalid");
  await expect(noMatches).toBeVisible();
  await expect(titles).toHaveCount(0);

  await shelf.getByRole("button", { name: "Folders", exact: true }).click();
  await expect(status.filter({ hasText: "No folders yet." })).toBeVisible();
  await submit(search, 'title:"');
  await checkInvalidNotice(shelf);
  await expect(status.filter({ hasText: "No folders yet." })).toBeVisible();

  await submit(search, 'title:notebook body:"synthetic article"');
  await expect(status.filter({ hasText: "Invalid search" })).toHaveCount(0);
  await shelf
    .getByRole("button", {
      name: compact ? "Library" : "Reading list",
      exact: true,
    })
    .click();
  await expect(titles).toHaveText([notebook]);
  await submit(search, 'title:notebook body:"literal markup"');
  await expect(noMatches).toBeVisible();
  await expect(titles).toHaveCount(0);

  for (const [correctField, wrongField] of [
    ["body:field", 'title:field body:"synthetic article"'],
    [
      'title:"organization notebook"',
      'title:notebook body:"organization notebook"',
    ],
  ]) {
    await submit(search, correctField);
    await expect(titles).toHaveText([notebook]);
    await submit(search, wrongField);
    await expect(noMatches).toBeVisible();
    await expect(titles).toHaveCount(0);
  }
}
