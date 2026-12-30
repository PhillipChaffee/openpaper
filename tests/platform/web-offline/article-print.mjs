import assert from "node:assert/strict";
import { checkPalette } from "./appearance.mjs";

// Use the actual packaged reader; the stub only prevents dispatch to a real printer.
export async function watchArticlePrint(page) {
  await page.addInitScript(() => {
    window.articlePrintCalls = 0;
    window.print = () => { window.articlePrintCalls += 1; };
  });
}

export async function checkArticlePrint({ page, chromium, articles, body, text, item, visibleAnchor, expect }) {
  const print = articles.getByRole("button", { name: "Print article", exact: true });
  const anchor = () => page.evaluate((id) => {
    const key = Object.keys(localStorage).find((name) =>
      name.startsWith("openpaper:browser:position:1:") && name.includes(id),
    );
    return key ? Number(localStorage.getItem(key)) : 0;
  }, item);
  await body.evaluate((node) => { node.scrollTop = node.scrollHeight * 0.55; });
  await expect.poll(anchor).toBeGreaterThan(100);
  const savedAnchor = await anchor();
  await expect.poll(() => visibleAnchor(body, savedAnchor)).toBe(true);
  assert.equal(await page.evaluate(() => window.articlePrintCalls), 0);
  await print.focus();
  await page.keyboard.press("Space");
  assert.equal(await page.evaluate(() => window.articlePrintCalls), 1);
  await expect(print).toBeFocused();
  const screen = await body.evaluate((node) => ({ height: node.clientHeight, scroll: node.scrollTop }));
  await page.emulateMedia({ media: "print" });
  try {
    await expect(print).toBeHidden();
    await expect(articles.locator(".article-progress")).toBeHidden();
    await expect(articles.locator(".article-estimate")).toBeHidden();
    await expect(page.locator("#saved-account")).toBeHidden();
    await expect(page.locator("#replica-items")).toBeHidden();
    await expect(page.locator("#session-logout")).toBeHidden();
    await expect(page.getByLabel("Appearance")).toBeHidden();
    assert.deepEqual(await page.evaluate(() => [
      getComputedStyle(document.documentElement).backgroundColor,
      getComputedStyle(document.documentElement).colorScheme,
      getComputedStyle(document.querySelector("#offline-articles")).backgroundColor,
      getComputedStyle(document.querySelector(".article-text")).color,
    ]), ["rgb(255, 255, 255)", "light", "rgb(255, 255, 255)", "rgb(0, 0, 0)"]);
    const layout = await body.evaluate((node) => {
      const source = node.firstChild;
      const points = [0, Math.floor(source.length / 2), source.length - 1];
      const bounds = points.map((offset) => {
        const range = document.createRange();
        range.setStart(source, offset);
        range.setEnd(source, offset + 1);
        const { top, bottom } = range.getBoundingClientRect();
        return { top, bottom };
      });
      return {
        text: node.textContent,
        printText: document.body.innerText,
        layout: getComputedStyle(node).overflow,
        height: node.clientHeight,
        scrollHeight: node.scrollHeight,
        bounds,
        box: node.getBoundingClientRect().toJSON(),
        elements: node.childElementCount,
      };
    });
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    assert.equal(layout.text, text);
    assert.equal(layout.elements, 0);
    assert.equal(layout.layout, "visible");
    assert.equal(layout.height, layout.scrollHeight);
    assert.ok(layout.height > screen.height * 3);
    assert.ok(layout.bounds[0].top >= layout.box.top);
    assert.ok(layout.bounds[1].top > layout.bounds[0].bottom);
    assert.ok(layout.bounds[2].top > layout.bounds[1].bottom);
    assert.ok(layout.bounds[2].bottom <= layout.box.bottom);
    const printed = layout.printText.trim();
    assert.ok(printed.endsWith(text.trim()));
    assert.deepEqual(printed.slice(0, -text.trim().length).trim().split(/\n+/u), [
      "Downloaded article handbook",
      "https://example.invalid/second",
    ]);
    if (chromium) {
      const pdf = await page.pdf({ format: "A4" });
      const pages = [...pdf.toString("latin1").matchAll(/\/Type\s*\/Page\b/gu)].length;
      assert.ok(pages >= 3, `Expected multipage PDF, saw ${pages} pages`);
      console.log(`offline article print PDF: ${pages} pages`);
    }
  } finally {
    await page.emulateMedia({ media: "screen" });
  }
  await checkPalette(page, expect, "dark", "dark");
  await expect.poll(() => body.evaluate((node) => node.clientHeight)).toBe(screen.height);
  await expect.poll(() => visibleAnchor(body, savedAnchor)).toBe(true);
  // Allow any deferred reading-position write from the screen transition to settle.
  await page.waitForTimeout(350);
  assert.equal(await anchor(), savedAnchor);
  await expect(body).toHaveText(text);
  await expect(print).toBeFocused();
  console.log(`offline article print preserved scalar anchor ${savedAnchor}`);
}
