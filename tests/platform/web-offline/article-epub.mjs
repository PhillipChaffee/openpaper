import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const verifier = fileURLToPath(new URL("verify-epub.py", import.meta.url));

export async function openExport(articles) {
  const menu = articles.locator(".article-export");
  if (!(await menu.evaluate((node) => node.open))) await menu.locator("summary").click();
}

export async function checkArticleEpub(page, articles, expected, expect) {
  await openExport(articles);
  const save = articles.getByRole("button", { name: "Save EPUB", exact: true });
  await expect(save).toBeVisible();
  await page.evaluate(() => {
    const create = URL.createObjectURL;
    window.articleEpubCalls = [];
    URL.createObjectURL = function(blob) {
      window.articleEpubCalls.push(blob.type);
      return create.call(this, blob);
    };
    window.restoreArticleDownload = () => { URL.createObjectURL = create; };
  });
  await save.focus();
  const pending = page.waitForEvent("download");
  await page.keyboard.press("Space");
  const exported = await pending;
  assert.equal(exported.suggestedFilename(), "openpaper-article.epub");
  assert.deepEqual(await page.evaluate(() => window.articleEpubCalls), ["application/epub+zip"]);
  execFileSync("python3", [verifier, await exported.path()], { input: JSON.stringify(expected) });
  await expect(save).toBeFocused();
  await page.evaluate(() => {
    URL.createObjectURL = () => { throw Error("Download denied"); };
  });
  try {
    await page.keyboard.press("Space");
    await expect(articles.getByRole("status", { name: "Article actions" })).toHaveText("Unable to save this article as EPUB.");
    await expect(save).toBeFocused();
  } finally {
    await page.evaluate(() => window.restoreArticleDownload());
  }
  console.log(`offline EPUB independently verified: ${expected.id}`);
}
