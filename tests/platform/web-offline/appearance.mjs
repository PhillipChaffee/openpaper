import assert from "node:assert/strict";

const colors = {
  light: { page: "rgb(246, 245, 239)", article: "rgb(252, 250, 245)" },
  dark: { page: "rgb(24, 32, 30)", article: "rgb(36, 46, 41)" },
};

function luminance(color) {
  const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/u.exec(color);
  assert.ok(rgb, "Expected an opaque computed RGB color: " + color);
  const linear = rgb.slice(1).map((channel) => {
    const value = Number(channel) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

// Compare rendered text, border and focus colors against their painted surfaces.
export async function checkContrast(page, pairs) {
  const measured = await page.evaluate(
    (pairs) =>
      pairs.map(([selector, surface, property]) => {
        const style = getComputedStyle(document.querySelector(selector));
        return {
          foreground: style[property ?? "color"],
          background: getComputedStyle(document.querySelector(surface))
            .backgroundColor,
          line: property === "borderTopColor" ? style.borderTopStyle : null,
        };
      }),
    pairs,
  );
  for (const [index, { foreground, background, line }] of measured.entries()) {
    const a = luminance(foreground);
    const b = luminance(background);
    const minimum = pairs[index][2] ? 3 : 4.5;
    if (line !== null) assert.equal(line, "solid");
    assert.ok(
      (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= minimum,
      `${pairs[index][0]} contrast: ${foreground} on ${background}`,
    );
  }
}

export async function checkPalette(page, expect, choice, theme) {
  await expect(page.getByLabel("Appearance")).toHaveValue(choice);
  await expect
    .poll(() =>
      page
        .locator("html")
        .evaluate((node) => getComputedStyle(node).backgroundColor),
    )
    .toBe(colors[theme].page);
}

export async function checkAppearance({ page, context, expect }) {
  const control = page.getByLabel("Appearance");
  const signInContrast = [
    [".masthead p", ".masthead"],
    ["#appearance", "#appearance"],
    ["#appearance", "#appearance", "borderTopColor"],
    ["h1", "html"],
    ["#session-status", "html"],
    ["#session-login input", "#session-login input"],
    ["#session-login input", "#session-login", "borderTopColor"],
    ["#session-login button", "#session-login button"],
    ["#storage-status", ".storage-panel"],
  ];
  await page.emulateMedia({ colorScheme: "light" });
  await checkPalette(page, expect, "system", "light");
  await checkContrast(page, signInContrast);
  await page.emulateMedia({ colorScheme: "dark" });
  await checkPalette(page, expect, "system", "dark");
  await checkContrast(page, signInContrast);
  await control.selectOption("light");
  await checkPalette(page, expect, "light", "light");
  await control.selectOption("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await checkPalette(page, expect, "dark", "dark");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await context.setOffline(true);
  await page.reload();
  await checkPalette(page, expect, "dark", "dark");
  await control.selectOption("system");
  await page.reload();
  await checkPalette(page, expect, "system", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await checkPalette(page, expect, "system", "dark");
  await context.setOffline(false);
}

export async function checkArticlePalette(page, expect, choice, theme) {
  await checkPalette(page, expect, choice, theme);
  const articles = page.locator("#offline-articles");
  await expect
    .poll(() =>
      articles.evaluate((node) => getComputedStyle(node).backgroundColor),
    )
    .toBe(colors[theme].article);
  const large = await articles
    .getByRole("button", { name: "Large type" })
    .getAttribute("aria-pressed");
  await checkContrast(page, [
    [".article-text", "#offline-articles"],
    ["#offline-articles h2", "#offline-articles"],
    ["#offline-articles small", "#offline-articles"],
    [".article-progress", "#offline-articles"],
    [".article-size", large === "true" ? ".article-size" : "#offline-articles"],
    [".article-save", "#offline-articles"],
    [".article-save", "#offline-articles", "borderTopColor"],
    [".article-print", "#offline-articles"],
  ]);
}
