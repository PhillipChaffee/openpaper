import assert from "node:assert/strict";

const colors = {
  light: { page: "rgb(252, 250, 245)", article: "rgb(252, 250, 245)" },
  dark: { page: "rgb(33, 31, 27)", article: "rgb(33, 31, 27)" },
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
    [".masthead svg", ".masthead"],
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

export async function checkLibraryShell(page, expect) {
  const viewport = page.viewportSize();
  const settings = page.getByRole("link", { name: "Library settings" });
  const masthead = page.locator(".masthead");
  const offlineNotice = page.locator("#library-session-notice");
  await expect(settings).toBeVisible();
  await expect(offlineNotice).toContainText("Offline");
  for (const width of [320, 390, 1320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const geometry = await page.evaluate(() => {
      const main = document.querySelector("main").getBoundingClientRect();
      return {
        left: main.left,
        width: main.width,
        viewport: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        rail: parseFloat(getComputedStyle(document.body).paddingInlineStart),
      };
    });
    assert.ok(geometry.scrollWidth <= width);
    await expect(settings).toBeInViewport();
    await expect(offlineNotice).toBeInViewport();
    const spacing = await page.evaluate(() => ({
      notice: document.querySelector(".folio-notices").getBoundingClientRect()
        .bottom,
      articles: document
        .querySelector("#offline-articles")
        .getBoundingClientRect().top,
      scrollPadding: parseFloat(
        getComputedStyle(document.documentElement).scrollPaddingBlockEnd,
      ),
    }));
    assert.ok(spacing.articles >= spacing.notice);
    if (width <= 760) {
      await expect(masthead).toBeHidden();
      assert.equal(geometry.rail, 0);
      const gutter = width <= 375 ? 16 : 24;
      assert.equal(geometry.left, gutter);
      assert.equal(geometry.width, geometry.viewport - 2 * gutter);
      assert.ok(spacing.scrollPadding >= 74);
    } else {
      await expect(masthead).toBeVisible();
      assert.ok(Math.abs(geometry.rail - 240.9) < 1);
      assert.ok(Math.abs(geometry.left - geometry.rail - 85.8) < 1);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const safeArea = await page.evaluate(() => {
    const root = document.documentElement;
    root.style.setProperty("--safe-area-top", "64px");
    root.style.setProperty("--safe-area-bottom", "24px");
    const height = parseFloat(
      getComputedStyle(document.querySelector("#article-capture > form"))
        .maxHeight,
    );
    const padding = parseFloat(getComputedStyle(root).scrollPaddingBlockEnd);
    root.style.removeProperty("--safe-area-top");
    root.style.removeProperty("--safe-area-bottom");
    return { height, padding };
  });
  assert.ok(safeArea.height <= 844 - 64 - 24 - 74 - 70);
  assert.ok(safeArea.padding >= 74 + 24);
  await settings.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#library-settings")).toBeFocused();
  await expect(page.locator("#automatic-downloads")).toBeInViewport();
  await expect(page.getByLabel("Appearance")).toBeVisible();
  await page.setViewportSize(viewport);
  await page.evaluate(() => window.scrollTo(0, 0));
}

export async function checkStandaloneShell(page, expect) {
  const viewport = page.viewportSize();
  for (const width of [390, 1320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(
      page.getByRole("heading", {
        name: "Your library",
        exact: true,
        level: 1,
      }),
    ).toBeVisible();
    await expect(page.getByLabel("Username")).toBeVisible();
    const positions = await page.evaluate(() => ({
      form: document.querySelector("#session-login").getBoundingClientRect()
        .bottom,
      library: document
        .querySelector("#session-library")
        .getBoundingClientRect().top,
      heading: document.querySelector("main > h1").getBoundingClientRect()
        .height,
    }));
    assert.ok(positions.form <= positions.library);
    assert.ok(positions.heading > 1);
  }
  await page.setViewportSize(viewport);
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
