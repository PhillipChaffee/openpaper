// Exercise the packaged document with real receipt and destination text present.
import assert from "node:assert/strict";

export async function verifyPopupAppearance(page) {
  const wordmark = page
    .getByRole("banner")
    .getByRole("heading", { name: "Openpaper" });
  assert.equal(await wordmark.isVisible(), true);
  await verifyEmptyAnnouncements(page);
  const history = page.getByText("Saved receipts", { exact: true });
  await history.click();
  for (const [colorScheme, paper, accent] of [
    ["light", "rgb(252, 250, 245)", "rgb(165, 61, 34)"],
    ["dark", "rgb(33, 31, 27)", "rgb(243, 171, 140)"],
  ]) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const width of [320, 390, 400]) {
      await page.setViewportSize({ width, height: 600 });
      const layout = await page.evaluate(async () => {
        await document.fonts.ready;
        const fonts = [...document.fonts].filter(
          (font) => font.status === "loaded",
        );
        return {
          fonts: fonts.map((font) => font.family.replaceAll('"', "")).sort(),
          paper: getComputedStyle(document.documentElement).backgroundColor,
          accent: getComputedStyle(document.querySelector("#page"))
            .backgroundColor,
          fits: document.documentElement.scrollWidth <= innerWidth,
        };
      });
      assert.deepEqual(layout, {
        fonts: ["DM Sans", "Newsreader"],
        paper,
        accent,
        fits: true,
      });
      for (const control of [
        "#page",
        "input[type=url]",
        "form button",
        "#attachment",
        "#desktop",
      ]) {
        assert.equal(await page.locator(control).isVisible(), true, control);
      }
    }
  }
  await history.click();
  await page.emulateMedia({ forcedColors: "active" });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  assert.equal(
    await page
      .locator(":focus-visible")
      .evaluate(
        (element) => parseFloat(getComputedStyle(element).outlineWidth) >= 2,
      ),
    true,
  );
  await page.emulateMedia({
    forcedColors: null,
    reducedMotion: null,
    colorScheme: null,
  });
}

// Inspect the initial markup before the controller publishes its first status.
async function verifyEmptyAnnouncements(page) {
  const initial = await page.context().newPage();
  try {
    await initial.route("**/popup.js", (route) => route.abort());
    await initial.setViewportSize({ width: 320, height: 600 });
    await initial.goto(page.url());
    await initial.locator("#reader-actions").evaluate((panel) => {
      panel.hidden = false;
      panel.querySelector("#reader-target").textContent =
        "Linked reader: " + "a".repeat(180);
      panel.querySelector("#reader-send").hidden = false;
    });
    assert.equal(await initial.getByRole("status").count(), 2);
    for (const selector of ["#reader-message", "output"]) {
      const region = initial.locator(selector);
      assert.deepEqual(
        await region.evaluate((element) => ({
          rendered: element.getClientRects().length > 0,
          height: element.getBoundingClientRect().height,
          margin: getComputedStyle(element).marginBlock,
        })),
        { rendered: true, height: 0, margin: "0px" },
      );
    }
    assert.equal(
      await initial
        .getByRole("button", { name: "Send page text to reader" })
        .isVisible(),
      true,
    );
    assert.equal(
      await initial.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
  } finally {
    await initial.close();
  }
}
