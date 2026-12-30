// Exercise the packaged document with real receipt and destination text present.
import assert from "node:assert/strict";

export async function verifyPopupAppearance(page) {
  const wordmark = page
    .getByRole("banner")
    .getByRole("heading", { name: "Openpaper" });
  assert.equal(await wordmark.isVisible(), true);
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
    await initial.evaluate(() => {
      for (const button of document.querySelectorAll("button"))
        button.disabled = false;
      document.querySelector("#reader-target").textContent =
        "https://reader.example · account:demo — Pending article ‘A page’";
      document.querySelector("#reader-send").textContent = "Retry send";
      document.querySelector("#reader-stop").hidden = false;
      document.querySelector("#reader-message").textContent =
        "Save not confirmed. Retry when the reader is ready.";
    });
    for (const width of [320, 390, 400]) {
      await initial.setViewportSize({ width, height: 498 });
      await initial.evaluate(() => window.scrollTo(0, 0));
      for (const selector of [
        "#reader-target",
        "#reader-send",
        "#reader-message",
      ]) {
        await verifyInViewport(initial, selector);
      }
      await initial.locator("output").evaluate((element) => {
        element.textContent = "Ready to save.";
      });
      if (width === 390) {
        await verifyInViewport(initial, "#reader-send");
        await verifyInViewport(initial, "#reader-message");
      }
      await initial.locator("output").evaluate((element) => {
        element.textContent = "";
      });
      await verifyKeyboard(initial, [
        "#page",
        "#reader-send",
        "#reader-link",
        "#reader-stop summary",
        "#save-options summary",
        "#receipt-details summary",
      ]);
    }
  } finally {
    await initial.close();
  }
}

async function verifyQuickSave(page) {
  for (const selector of ["#page", "output"])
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
