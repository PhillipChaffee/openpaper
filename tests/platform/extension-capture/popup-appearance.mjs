// Exercise the packaged document with real receipt and destination text present.
import assert from "node:assert/strict";

export async function verifyPopupAppearance(page) {
  const wordmark = page
    .getByRole("banner")
    .getByRole("heading", { name: "Openpaper" });
  assert.equal(await wordmark.isVisible(), true);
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
