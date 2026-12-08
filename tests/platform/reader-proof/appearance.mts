import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 740, height: 700 } });
  await page.addInitScript(() => {
    const text = Array.from({ length: 100 }, (_, i) =>
      `Field entry ${i}: 😀 courtyard orchid and repeated words for the reading-position fixture.`
    ).join("\n");
    const start = Array.from(text.slice(0, text.indexOf("Field entry 46"))).length;
    const key = { library: "garden", store: [2, 1], item: "orchid", capture: "journal" };
    window.__TAURI_INTERNALS__ = { invoke: async (name) => {
      if (name === "saved_articles") return [{ title: "Journal", key }];
      if (name === "open_captured_article") return {
        text, revision: location.hash || "original", extraction: "Ready",
        notes: [["note", [String(start), String(start + 14)], "Bloom"]],
      };
      throw new Error("Unexpected command " + name);
    }};
  });
  await page.goto(process.argv[2]);
  const open = () => page.getByRole("button", { name: "Journal" }).click();
  await open();
  const size = page.getByRole("button", { name: "Large type" });
  assert.equal(await size.count(), 1, "saved article must expose a large-type control");
  const article = page.locator("#captured-text");
  const mark = article.locator("mark");
  await mark.evaluate(el => { const a = el.closest("article"); a.scrollTop += el.getBoundingClientRect().top - a.getBoundingClientRect().top; });
  const relative = () => mark.evaluate(el => el.getBoundingClientRect().top - el.closest("article").getBoundingClientRect().top);
  await page.waitForFunction(() => Object.keys(localStorage).some(k => k.startsWith("openpaper:reader:position:")));
  const anchor = () => page.evaluate(() => localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith("openpaper:reader:position:"))));
  const original = await anchor();
  assert.ok(Number(original) > 0);
  await size.focus();
  await page.keyboard.press("Space");
  assert.equal(await article.evaluate(el => getComputedStyle(el).fontSize), "32px");
  assert.ok(Math.abs(await relative()) < 40);
  assert.equal(await anchor(), original);
  await page.setViewportSize({ width: 460, height: 700 });
  await page.waitForFunction(() => Math.abs(document.querySelector("mark").getBoundingClientRect().top - document.querySelector("article").getBoundingClientRect().top) < 40);
  await page.reload();
  await open();
  assert.equal(await size.getAttribute("aria-pressed"), "true");
  assert.equal(await mark.textContent(), "Field entry 46");
  assert.ok(Math.abs(await relative()) < 40);
  assert.equal(await anchor(), original);
  await page.goto(process.argv[2] + "#replacement");
  await page.reload();
  await open();
  assert.equal(await article.evaluate(el => el.scrollTop), 0);
  console.log(JSON.stringify({ original, restoredQuote: await mark.textContent(), changedRevisionTop: 0 }));
} finally { await browser.close(); }
