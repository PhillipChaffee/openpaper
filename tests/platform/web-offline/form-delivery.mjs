import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

// Lose the first successful response *after* the service has committed the
// write. Retain the synthetic receipt for comparison with the actual retry.
export function loseFirstReply(path = "/v1/captures") {
  let saved;
  return {
    intercept(req, res, reply) {
      if (
        saved ||
        req.method !== "POST" ||
        req.url !== path ||
        reply.statusCode !== 200
      )
        return false;
      const parts = [];
      reply.on("data", (part) => parts.push(part));
      reply.on("end", () => {
        saved = Buffer.concat(parts);
        // A closed keep-alive socket may be retried transparently by Chrome.
        // Return a gateway error without the acknowledgement instead.
        res.writeHead(502).end();
      });
      return true;
    },
    first() {
      assert.ok(saved, "The first request reached the server and succeeded");
      return saved;
    },
  };
}

// Both tabs start with no pending article. Keep the losing editor intact,
// remove the other copy from a review tab, then retire the stale retry.
async function checkCompetingTabs(sender, page) {
  const other = await sender.newPage();
  await other.goto("/");
  for (const tab of [page, other]) {
    await tab.getByText("Save an article", { exact: true }).click();
    await tab.locator("#capture-title").fill("Draft for this tab");
  }
  await page.locator("#capture-text").fill("First tab");
  await other.locator("#capture-text").fill("Text to keep in the other tab");
  await sender.setOffline(true);
  try {
    await page.locator("#capture-submit").click();
    await expect(page.locator("#capture-status")).toContainText(
      "Save not confirmed",
    );
  } finally {
    await sender.setOffline(false);
  }
  await other.locator("#capture-submit").click();
  const link = other.getByRole("link", { name: /Review the pending article/u });
  await expect(link).toBeVisible();
  const [review] = await Promise.all([
    sender.waitForEvent("page"),
    link.click(),
  ]);
  await expect(review.locator("#capture-text")).toHaveValue("First tab");
  await review.getByText("Stop retrying", { exact: true }).click();
  await review.getByRole("button", { name: "Remove pending copy" }).click();
  await expect(review.locator("#capture-status")).toHaveText(
    "Pending copy removed.",
  );
  await review.close();
  await page.getByRole("button", { name: "Retry save" }).click();
  await expect(page.locator("#capture-status")).toContainText(
    "no longer pending",
  );
  await expect(page.locator("#capture-text")).toHaveValue("");
  await expect(other.locator("#capture-text")).toHaveValue(
    "Text to keep in the other tab",
  );
  await expect(other.locator("#capture-text")).toBeEditable();
  await other.close();
}

// Use a different browser profile so the receiving reader cannot see any
// of the sender's cookies, grant, IndexedDB contents or cached assets.
export async function submitArticle(browser, credentials, article, proof) {
  const { origin, device, loss } = proof;
  const sender = await browser.newContext({ baseURL: origin });
  try {
    const page = await sender.newPage();
    page.setDefaultTimeout(10_000);
    await page.setViewportSize({ width: 360, height: 720 });
    await page.goto("/");
    await expect(page.locator("#session-status")).toHaveText("Signed out.");
    await expect(page.locator("#article-capture")).toHaveCount(0);
    await page.getByLabel("Username").fill(credentials.username);
    await page.getByLabel("Password").fill(credentials.password);
    const [login] = await Promise.all([
      page.waitForResponse(origin + "/v1/login"),
      page.getByRole("button", { name: "Sign in", exact: true }).click(),
    ]);
    assert.equal(login.status(), 200);
    assert.notEqual((await login.json()).device, device);

    const panel = page.locator("#article-capture");
    const message = panel.locator("output");
    await panel.getByText("Save an article", { exact: true }).click();
    const title = panel.getByLabel("Title");
    const url = panel.getByLabel("Source URL (optional)");
    const text = panel.getByLabel("Article text");
    await title.fill(article.title);
    await url.fill(article.url);
    await text.fill(article.text);
    assert.ok(
      await page.evaluate(() => document.body.scrollWidth <= innerWidth),
      "The form should fit a narrow screen",
    );
    const sent = [];
    page.on("request", (request) => {
      if (request.url() === origin + "/v1/captures")
        sent.push(request.postDataBuffer());
    });
    await panel.getByRole("button", { name: "Save to library" }).click();
    await expect(message).toContainText("Save not confirmed");
    const first = loss.first();
    assert.equal(sent.length, 1);
    await page.reload();
    const retry = panel.getByRole("button", { name: "Retry save" });
    await expect(retry).toBeEnabled();
    await expect(title).toHaveValue(article.title);
    await expect(url).toHaveValue(article.url);
    await expect(text).toHaveValue(article.text);
    await expect(text).not.toBeEditable();
    assert.equal(sent.length, 1, "Opening a draft must not transmit it");
    const [response] = await Promise.all([
      page.waitForResponse(origin + "/v1/captures"),
      retry.click(),
    ]);
    assert.equal(response.status(), 200);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0], "Retry the original frozen request");
    assert.deepEqual(await response.body(), first, "Recover the same receipt");
    await expect(message).toContainText("Saved to your library");
    await expect(text).toHaveValue("");
    await expect(text).toBeEditable();
    await expect(page.locator("#offline-articles")).toContainText(
      "1 confirmed article.",
    );
    await page.reload();
    await expect(panel).toBeVisible();
    await expect(panel).not.toHaveAttribute("open", "");
    await checkCompetingTabs(sender, page);
    assert.equal(sent.length, 2);
    return JSON.parse(first.toString("utf8")).payload.Receipt.item;
  } finally {
    await sender.close();
  }
}
