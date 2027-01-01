// Exercise the packaged document with real receipt and destination text present.
import assert from "node:assert/strict";
import { verifyReaderPresentation } from "./popup-reader-appearance.mjs";

export async function verifyPopupAppearance(page) {
  const wordmark = page
    .getByRole("banner")
    .getByRole("heading", { name: "Openpaper" });
  assert.equal(await wordmark.isVisible(), true);
  await verifyManualStatus(page);
  await verifyReaderPresentation(page);
  await verifyEmptyAnnouncements(page);
  for (const [colorScheme, paper, accent] of [
    ["light", "rgb(252, 250, 245)", "rgb(165, 61, 34)"],
    ["dark", "rgb(33, 31, 27)", "rgb(243, 171, 140)"],
  ]) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const width of [320, 390, 400]) {
      await page.setViewportSize({ width, height: 498 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await verifyQuickSave(page);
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
      await verifyKeyboard(page, ["#page", "#save-options summary"]);
      await page.keyboard.press("Enter");
      await verifyKeyboard(page, [
        "#save-options summary",
        "input[type=url]",
        "form button",
        "#attachment",
        "#desktop",
        "#receipt-details summary",
      ]);
      await page.locator("#save-options summary").focus();
      await page.keyboard.press("Enter");
      assert.equal(
        await page.locator("#save-options").evaluate((element) => element.open),
        false,
      );
    }
  }
  await page.locator("#receipt-details summary").focus();
  await page.keyboard.press("Enter");
  assert.equal(
    await page
      .locator("details")
      .last()
      .evaluate((element) => element.open),
    true,
  );
  await page.keyboard.press("Enter");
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
    await initial.setViewportSize({ width: 320, height: 498 });
    await initial.goto(page.url());
    await initial.locator("#reader-actions").evaluate((panel) => {
      panel.hidden = false;
      panel.querySelector("#reader-target").textContent =
        "Linked reader: " + "a".repeat(180);
      panel.querySelector("#reader-send").hidden = false;
    });
    assert.equal(await initial.getByRole("status").count(), 2);
    assert.equal(
      await initial
        .locator("#page")
        .evaluate(
          (element) => element.getBoundingClientRect().bottom <= innerHeight,
        ),
      true,
      "Everyday save must fit even with a linked destination",
    );
    for (const selector of ["#reader-message", "#capture-result output"]) {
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

async function verifyQuickSave(page) {
  for (const selector of ["#page", "#capture-result output"])
    await verifyInViewport(page, selector);
}

async function verifyInViewport(page, selector) {
  const layout = await page.locator(selector).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      height: rect.height,
      viewport: innerHeight,
    };
  });
  assert.ok(
    layout.top >= 0 && layout.height > 0 && layout.bottom <= layout.viewport,
    `${selector} must fit the initial toolbar viewport: ${JSON.stringify(layout)}`,
  );
}

async function verifyKeyboard(page, controls) {
  await page.locator(controls[0]).focus();
  for (const selector of controls.slice(1)) {
    await page.keyboard.press("Tab");
    assert.equal(
      await page
        .locator(selector)
        .evaluate((element) => element === document.activeElement),
      true,
      selector,
    );
  }
}

async function verifyManualStatus(page) {
  const context = await page
    .context()
    .browser()
    .newContext({
      viewport: { width: 390, height: 498 },
    });
  try {
    const popup = await context.newPage();
    await popup.addInitScript(() => {
      window.browser = { scripting: {} };
    });
    await popup.goto(page.url());
    await popup.waitForFunction(
      () =>
        !document.querySelector("#reader-link").disabled &&
        !document.querySelector("#page").disabled,
    );
    assert.equal(
      await popup.evaluate(() => scrollY),
      0,
      "Opening must stay at the top",
    );
    await verifyKeyboard(popup, [
      "#page",
      "#reader-link",
      "#save-options summary",
    ]);
    await popup.keyboard.press("Enter");
    await popup.keyboard.press("Tab");
    const address = popup.locator("input[type=url]");
    assert.equal(
      await address.evaluate((element) => element === document.activeElement),
      true,
    );
    await popup.keyboard.type("https://user:pass@example.test/");
    await popup.keyboard.press("Tab");
    assert.equal(
      await popup
        .locator("form button")
        .evaluate((element) => element === document.activeElement),
      true,
    );
    assert.ok(
      await popup.evaluate(() => scrollY > 0),
      "Manual field must exercise the scrolled toolbar",
    );
    await popup.keyboard.press("Enter");
    await popup.waitForFunction(() =>
      document
        .querySelector("#capture-result output")
        .textContent.includes("without credentials"),
    );
    await verifyInViewport(popup, "#capture-result output");
    assert.equal(
      await popup
        .locator("form button")
        .evaluate((element) => element === document.activeElement),
      true,
      "Manual errors return focus to the submit button",
    );
    await address.focus();
    await address.fill("https://example.test/manual");
    await popup.keyboard.press("Tab");
    await popup.keyboard.press("Enter");
    await popup.waitForFunction(
      () =>
        document.querySelector("#capture-result output").textContent ===
        "Saved in extension library.",
    );
    await verifyInViewport(popup, "#capture-result output");
    assert.equal(
      await popup
        .locator("form button")
        .evaluate((element) => element === document.activeElement),
      true,
      "Manual success returns focus to the submit button",
    );
  } finally {
    await context.close();
  }
}
