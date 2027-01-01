import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { checkArticleEpub, openExport } from "./article-epub.mjs";
import { checkFind, checkFindClosed } from "./article-find.mjs";
import { checkPaced, checkPacedDirection, longWord, switchPacedReplica } from "./paced-reading.mjs";
import { checkArticlePrint, checkFullscreenPrintLayout, printPages, watchArticlePrint } from "./article-print.mjs";
import { checkArticlePalette, checkContrast, checkPalette } from "./appearance.mjs";
import { createHash } from "node:crypto";

const preferencePrefix = "openpaper:browser:position:1:";
const sizePreference = "openpaper:browser:large-type:1";
const repeatedLine =
  "Repeated article 雪 😀 e\u0301 with enough words for different viewport line widths.\n";

async function visibleAnchor(body, offset) {
  return body.evaluate((node, index) => {
    const text = node.firstChild;
    const start = Array.from(text.data).slice(0, index).join("").length;
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + Array.from(text.data.slice(start))[0].length);
    const character = range.getBoundingClientRect();
    const edge = node.getBoundingClientRect().top + node.clientTop;
    return (
      character.bottom > edge - 1 &&
      character.top <
        edge + Number.parseFloat(getComputedStyle(node).lineHeight)
    );
  }, offset);
}

async function readingPosition(page, body, sizeControl, expect, tabKey) {
  const storage = () =>
    page.evaluate((prefix) => {
      const key = Object.keys(localStorage).find((name) =>
        name.startsWith(prefix),
      );
      return key ? [key, Number(localStorage.getItem(key))] : null;
    }, preferencePrefix);
  const favorite = page.getByRole("button", { name: "Favorite on this device" });
  const archive = page.getByRole("button", { name: "Archive", exact: true });
  await page.keyboard.press(tabKey);
  await expect(page.locator(".article-typography summary")).toBeFocused();
  await page.keyboard.press(tabKey);
  await expect(favorite).toBeFocused();
  await expect(favorite).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Space");
  await expect(favorite).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(favorite).toHaveAttribute("aria-pressed", "false");
  await expect(archive).toBeEnabled();
  await page.keyboard.press(tabKey);
  await expect(archive).toBeFocused();
  await page.keyboard.press(tabKey);
  await expect(body).toBeFocused();
  await page.keyboard.press(tabKey);
  await expect(sizeControl).toBeFocused();
  await expect(sizeControl).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press(tabKey);
  const menu = page.locator(".article-export");
  await expect(menu.locator("summary")).toBeFocused();
  await expect(menu.locator("summary")).toHaveText("Export and print");
  await expect(menu).not.toHaveAttribute("open", "");
  await expect(menu.locator("button")).toHaveCount(3);
  for (const button of await menu.locator("button").all()) {
    await expect(button).toBeHidden();
  }
  await page.keyboard.press("Enter");
  await page.keyboard.press(tabKey);
  await expect(page.getByRole("button", { name: "Save article JSON" })).toBeFocused();
  await page.keyboard.press(tabKey);
  await expect(page.getByRole("button", { name: "Print article" })).toBeFocused();
  await page.keyboard.press(tabKey);
  await expect(page.getByRole("button", { name: "Save EPUB" })).toBeFocused();
  await page.keyboard.press(tabKey);
  await expect(page.locator(".article-find summary")).toBeFocused();
  await page.keyboard.press(tabKey);
  await expect(page.locator(".article-pace summary")).toBeFocused();
  await page.keyboard.press(tabKey);
  const highlights = page.locator("details.article-highlights");
  await expect(highlights.locator(":scope > summary")).toBeFocused();
  await expect(highlights.locator(":scope > summary")).toHaveText("Highlights and notes");
  await expect(highlights).not.toHaveAttribute("open");
  await page.keyboard.press(tabKey);
  const tags = page.locator("details.article-tags");
  await expect(tags.locator(":scope > summary")).toBeFocused();
  await expect(tags.locator(":scope > summary")).toHaveText("Tags");
  await expect(tags).not.toHaveAttribute("open");
  await page.keyboard.press(tabKey);
  await expect(page.getByRole("button", { name: "Move to Trash", exact: true })).toBeFocused();
  await body.focus();
  await expect(body).toBeFocused();
  await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBe(0);
  await page.keyboard.press("PageDown");
  await expect
    .poll(() => body.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
  await expect.poll(async () => (await storage())?.[1] ?? 0).toBeGreaterThan(0);
  const [, keyboardAnchor] = await storage();
  await body.evaluate((node) => {
    node.scrollTop = node.scrollHeight * 0.55;
  });
  await expect
    .poll(async () => (await storage())?.[1] ?? 0)
    .toBeGreaterThan(keyboardAnchor + 100);
  const [key, anchor] = await storage();
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  const size = page.viewportSize();
  await page.setViewportSize({ width: 420, height: 740 });
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await page.setViewportSize(size);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  return { key, anchor };
}

async function checkFullscreen(page, body, { key, anchor }, text, expect) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  const reader = page.locator("#offline-articles .folio-reader");
  const ordinaryPages = await printPages(page);
  assert.ok(ordinaryPages >= 3, `Expected a multipage reference, saw ${ordinaryPages} pages`);
  const panel = reader.locator(".article-typography");
  const summary = panel.getByText("Reading style", { exact: true });
  await summary.press("Enter");
  await panel.getByRole("button", { name: "Enter full screen" }).press("Space");

  await expect.poll(() => reader.evaluate((node) => document.fullscreenElement === node)).toBe(true);
  await expect(panel).not.toHaveAttribute("open");
  await expect(body).toBeFocused();
  await expect(body).toBeInViewport();
  assert.ok(await body.evaluate((node) => node.matches(":focus-visible")));
  await expect(body).toHaveCSS("outline-width", "3px");
  await checkContrast(page, [[".article-text", ".folio-reader:fullscreen", "outlineColor"]]);
  assert.equal(await body.textContent(), text);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);

  const surface = await reader.boundingBox();
  assert.deepEqual(surface, { x: 0, y: 0, width: 390, height: 844 });
  assert.ok(await reader.evaluate((node) => node.scrollWidth <= node.clientWidth),
    "Full-screen controls fit without horizontal scrolling");
  const meter = reader.locator("progress.folio-progress");
  await expect(meter).toBeVisible();
  await expect(meter).toBeInViewport();
  const bar = await meter.boundingBox();
  assert.ok(Math.abs(bar.x) <= 1 && Math.abs(bar.x + bar.width - 390) <= 1,
    "Full-screen progress spans the 390px viewport");
  const bounds = await body.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390,
    "Article text fits inside the full-screen viewport");
  const original = await body.evaluateHandle((node) => node.firstChild);
  assert.equal(await printPages(page), ordinaryPages, "Full screen preserves every printed page");
  await expect(body).toBeFocused();
  await checkFullscreenPrintLayout(page, text, bounds.height);
  await expect(body).toBeFocused();
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  // Let a deferred bookmark write from the screen transition settle.
  await page.waitForTimeout(350);
  assert.equal(await page.evaluate((key) => Number(localStorage.getItem(key)), key), anchor);
  assert.ok(await body.evaluate((node, original) => node.firstChild === original, original));
  await original.dispose();
  assert.equal(await reader.evaluate((node) => document.fullscreenElement === node), true);
  console.log(`full-screen article print PDF: ${ordinaryPages} A4 pages, scalar ${anchor}`);
  await summary.press("Enter");
  await panel.getByRole("button", { name: "Exit full screen" }).press("Enter");
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await expect(panel).not.toHaveAttribute("open");
  await expect(summary).toBeFocused();
  await expect(summary).toBeInViewport();
  assert.ok(await summary.evaluate((node) => node.matches(":focus-visible")));
  await expect(summary).toHaveCSS("outline-width", "3px");
  await checkContrast(page, [[".article-typography summary", "#offline-articles", "outlineColor"]]);
  assert.equal(await body.textContent(), text);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await page.setViewportSize(viewport);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
}

const textSizes = [
  ["small", "Small", "small", "false"],
  ["standard", "Standard", "false", "false"],
  ["larger", "Slightly larger", "larger", "false"],
  ["large", "Large", "true", "true"],
  ["extra-large", "Extra large", "extra-large", "true"],
];

async function checkSizeChoice(page, control, choice, expect) {
  const [value, , stored, pressed] = textSizes.find(([value]) => value === choice);
  await expect(page.locator("#article-style-size")).toHaveValue(value);
  await expect(control).toHaveAttribute("aria-pressed", pressed);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), sizePreference), stored);
}

async function textSize(page, body, control, anchor, text, expect) {
  const dimensions = () =>
    body.evaluate((node) => ({
      width: node.clientWidth,
      height: node.clientHeight,
      font: Number.parseFloat(getComputedStyle(node).fontSize),
    }));
  const size = page.viewportSize();
  await page.setViewportSize({ width: 420, height: 740 });
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  const original = await dimensions();
  await control.focus();
  await page.keyboard.press("Space");
  await expect(control).toBeFocused();
  await expect(control).toHaveAttribute("aria-pressed", "true");
  const enlarged = await dimensions();
  assert.equal(enlarged.width, original.width);
  assert.equal(enlarged.height, original.height);
  assert.ok(enlarged.font > original.font);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await page.keyboard.press("Space");
  await expect(control).toHaveAttribute("aria-pressed", "false");
  assert.deepEqual(await dimensions(), original);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await page.keyboard.press("Space");
  await expect(control).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize(size);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  assert.equal(
    await page.evaluate((key) => localStorage.getItem(key), sizePreference),
    "true",
  );

  const summary = page.getByText("Reading style", { exact: true });
  await summary.click();
  const select = page.locator("#article-style-size");
  await expect(select.locator("option")).toHaveText(textSizes.map(([, label]) => label));
  await checkSizeChoice(page, control, "large", expect);
  const typography = () => body.evaluate((node) => {
    const { fontSize, lineHeight } = getComputedStyle(node);
    return { fontSize, lineHeight };
  });
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 740 });
    await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
    const fonts = [];
    const printStyles = [];
    for (const [choice, label] of textSizes) {
      await select.selectOption({ label });
      await checkSizeChoice(page, control, choice, expect);
      await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
      fonts.push((await dimensions()).font);
      if (width === 1280) {
        const screen = await typography();
        await page.emulateMedia({ media: "print" });
        try {
          printStyles.push(await typography());
        } finally {
          await page.emulateMedia({ media: null });
        }
        await checkSizeChoice(page, control, choice, expect);
        assert.deepEqual(await typography(), screen, `${label} returned to its screen typography`);
        await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
      }
    }
    assert.ok(fonts.every((font, index) => index === 0 || font > fonts[index - 1]),
      `Strictly increasing text sizes at ${width}px: ${fonts.join(", ")}`);
    assert.equal(await body.textContent(), text);
    if (width === 320) {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok(await body.evaluate((node) => node.scrollWidth <= node.clientWidth));
    } else {
      const standard = printStyles[textSizes.findIndex(([choice]) => choice === "standard")];
      assert.deepEqual(printStyles, textSizes.map(() => standard),
        "Every screen text size uses Standard print font size and line height");
    }
  }
  await control.click();
  await checkSizeChoice(page, control, "standard", expect);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await select.selectOption({ label: "Slightly larger" });
  await checkSizeChoice(page, control, "larger", expect);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await control.click();
  await checkSizeChoice(page, control, "large", expect);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await page.setViewportSize(size);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await summary.click();
  assert.equal(await body.textContent(), text);
}

async function currentProgress(body, indicator, expect) {
  await expect
    .poll(async () => {
      const expected = await body.evaluate((node) => {
        const distance = node.scrollHeight - node.clientHeight;
        return distance - node.scrollTop <= 1
          ? 100
          : Math.floor((node.scrollTop / distance) * 100);
      });
      return (await indicator.textContent()) === `Reading progress: ${expected}%`;
    })
    .toBe(true);
}

const stylePreference = "openpaper:browser:reading-style:1";
const chosenStyle = { font: "mono", spacing: "relaxed", width: "narrow", alignment: "justify" };

async function checkTypography(page, body, anchor, expect) {
  const panel = page.locator(".article-typography");
  const summary = panel.locator("summary");
  await expect(panel).not.toHaveAttribute("open");
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(panel).toHaveAttribute("open", "");
  const dimensions = () => body.evaluate((node) => {
    const style = getComputedStyle(node);
    return { width: Number.parseFloat(style.maxWidth), spacing: Number.parseFloat(style.lineHeight) / Number.parseFloat(style.fontSize) };
  });
  for (const [name, choice] of Object.entries(chosenStyle)) {
    const control = panel.locator("#article-style-" + name);
    const before = await dimensions();
    await control.focus();
    const alternate = { font: "sans", spacing: "compact", width: "wide" }[name];
    if (alternate) {
      await control.selectOption(alternate);
      await expect(body).toHaveAttribute("data-reading-" + name, alternate);
      await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
      if (name === "font") await expect(body).toHaveCSS("font-family", /sans-serif/u);
      if (name === "spacing") assert.ok((await dimensions()).spacing < before.spacing);
      if (name === "width") assert.ok((await dimensions()).width > before.width);
    }
    await control.selectOption(choice);
    await expect(control).toBeFocused();
    await expect(body).toHaveAttribute("data-reading-" + name, choice);
    await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
    const after = await dimensions();
    if (name === "width") assert.ok(after.width < before.width);
    if (name === "spacing") assert.ok(after.spacing > before.spacing);
  }
  await expect(body).toHaveCSS("font-family", /monospace/u);
  await expect(body).toHaveCSS("text-align", "justify");
  assert.deepEqual(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), stylePreference), chosenStyle);
  const original = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 640 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const controls = panel.locator("select, button").or(page.locator(".article-export button"));
  for (const control of await controls.all()) {
    const box = await control.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 320);
  }
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await page.setViewportSize(original);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await summary.click();
  await expect(panel).not.toHaveAttribute("open");
}

async function checkSavedTypography(page, body, expect) {
  for (const [name, choice] of Object.entries(chosenStyle)) {
    await expect(page.locator("#article-style-" + name)).toHaveValue(choice);
    await expect(body).toHaveAttribute("data-reading-" + name, choice);
  }
}

// This controlled fixture contains only letter runs, combining accents and literal markup.
// Count those known word spans independently of engine-dependent Intl segmentation.
async function currentTime(body, estimate, expect) {
  const expected = await body.evaluate((node) => {
    const text = node.firstChild.data;
    const offsets = [0];
    for (const scalar of text) offsets.push(offsets.at(-1) + scalar.length);
    let low = 0;
    let high = offsets.length - 2;
    const edge = node.getBoundingClientRect().top + node.clientTop;
    const range = document.createRange();
    if (node.scrollTop !== 0) {
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        range.setStart(node.firstChild, offsets[middle]);
        range.setEnd(node.firstChild, offsets[middle + 1]);
        if (range.getBoundingClientRect().bottom <= edge) low = middle + 1;
        else high = middle;
      }
    }
    const spans = [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)];
    if (![1687, 1692].includes(spans.length))
      throw Error("Unexpected reading-time fixture word count");
    const words = spans.filter((word) => word.index + word[0].length > offsets[low]).length;
    const duration = words > 0 && words < 200 ? "under 1 min" : `${Math.ceil(words / 200)} min`;
    return `Estimated time from here: ${duration} (200 words/min)`;
  });
  await expect(estimate).toHaveText(expected);
  return expected;
}

const migrationIdentity = {
  server: "server:550e8400-e29b-41d4-a716-446655440000",
  account: "account:550e8400-e29b-41d4-a716-446655440088",
  library: "library:550e8400-e29b-41d4-a716-446655440000",
  device: "device:550e8400-e29b-41d4-a716-446655440088",
  epoch: "incarnation:550e8400-e29b-41d4-a716-446655440000",
};
const migrationTitle = "Article saved before the shell update";
const migrationText = "A saved article 雪 😀\n" + repeatedLine.repeat(140);
const reply = (response, status, json = {}) =>
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(json));
async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  assert.equal(request.headers["content-type"], "application/json");
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Commit a verified V2 article and reading preferences through the previous shell.
export async function saveBeforeShellUpdate({ page, expect, confirmed, setArticleService }) {
  const record = confirmed.payload.Changes.changes[0];
  const item = record.effect.item;
  const { device, epoch, ...destination } = migrationIdentity;
  let signedIn = false;
  let polls = 0;
  setArticleService(async (request, response) => {
    if (request.url === "/v1/login") {
      assert.deepEqual(await readJson(request), { username: "migration-user", password: "migration-password" });
      signedIn = true;
      return reply(response, 200, { device, csrf: "migration-csrf" });
    }
    if (request.url === "/v1/session")
      return signedIn ? reply(response, 200, migrationIdentity) : reply(response, 401);
    assert.equal(request.url, "/v2/changes");
    assert.equal(request.method, "POST");
    assert.equal(request.headers["x-csrf-token"], "migration-csrf");
    assert.equal(signedIn, true);
    const poll = await readJson(request);
    assert.equal(poll.epoch, epoch);
    assert.equal(poll.cursor, null);
    polls += 1;
    return reply(response, 200, {
      version: 2, destination, epoch, stream: "shell-migration", start: 0,
      cursor: "migration-complete", high_water: 3,
      events: [
        { position: 1, action: "put", kind: "libraries", id: destination.library, generation: 1, body: { id: destination.library, name: "Library" } },
        { position: 2, action: "put", kind: "items", id: item, generation: 1, body: { id: item, title: migrationTitle, text: migrationText, url: null } },
        { position: 3, action: "typed", record },
      ],
    });
  });
  await page.reload();
  await expect(page.locator("#session-status")).toHaveText("Signed out.");
  await page.getByLabel("Username").fill("migration-user");
  await page.getByLabel("Password").fill("migration-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const download = page.getByRole("button", { name: "Download articles" });
  await expect(download).toBeEnabled();
  await download.click();
  await expect(page.locator("#download-status")).toHaveText("Available articles downloaded.");
  assert.equal(polls, 1);
  await page.getByRole("button", { name: "Create folder" }).click();
  const status = page.locator("#replica-status");
  await expect(status).toContainText("Pending edit operation:");
  const pending = await status.textContent();
  const articles = page.locator("#offline-articles");
  await articles.getByRole("button", { name: new RegExp(migrationTitle, "u") }).click();
  const body = articles.locator(".article-text");
  await expect(body).toBeVisible();
  assert.equal(await body.textContent(), migrationText);
  const size = articles.getByRole("button", { name: "Large type" });
  await size.click();
  await expect(size).toHaveAttribute("aria-pressed", "true");
  await body.evaluate((node) => { node.scrollTop = node.scrollHeight * 0.55; });
  const readAnchor = () => page.evaluate(({ prefix, item }) => {
    const key = Object.keys(localStorage).find((name) => name.startsWith(prefix) && name.includes(item));
    return key ? [key, Number(localStorage.getItem(key))] : null;
  }, { prefix: preferencePrefix, item });
  await expect.poll(async () => (await readAnchor())?.[1] ?? 0).toBeGreaterThan(100);
  const [key, anchor] = await readAnchor();
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), sizePreference), "true");
  return { pending, key, anchor };
}

// The replacement shell starts offline and must recover this exact local reader state.
export async function checkAfterShellUpdate({ page, expect, saved }) {
  await expect(page.locator("#session-status")).toHaveText("Offline saved account " + migrationIdentity.account);
  await expect(page.locator("#replica-status")).toHaveText(saved.pending);
  const articles = page.locator("#offline-articles");
  await articles.getByRole("button", { name: new RegExp(migrationTitle, "u") }).click();
  const body = articles.locator(".article-text");
  await expect(body).toBeVisible();
  assert.equal(await body.textContent(), migrationText);
  await expect(articles.getByRole("button", { name: "Large type" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => visibleAnchor(body, saved.anchor)).toBe(true);
  assert.deepEqual(await page.evaluate(({ key, size }) => [localStorage.getItem(key), localStorage.getItem(size)], { key: saved.key, size: sizePreference }), [String(saved.anchor), "true"]);
  console.log(`shell upgrade preserved V2 body, large type, scalar anchor ${saved.anchor} and pending edit`);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
}

const directionTitle = "مرحبا بالعالم 123";
const directionUrl = "https://example.invalid/rtl?chapter=123";
const directionText = "مرحبا بالعالم 123\n\nEnglish code = 456\n\nשלום עולם 789\n\n" +
  "إلى البحر في المساء. سكنت الرياح تحت السماء. 海辺までの旅。🌊";

async function checkArticleDirection({ articles, expect, page }) {
  const row = articles.getByRole("button", { name: /example\.invalid\/rtl/u });
  const title = row.locator("strong");
  const url = row.getByText(directionUrl, { exact: true });
  await expect(title).toHaveText(directionTitle);
  await expect(title).toHaveCSS("direction", "rtl");
  await expect(url).toHaveText(directionUrl);
  await expect(url).toHaveCSS("direction", "ltr");
  await expect(row).toHaveCSS("direction", "ltr");
  assert.ok(await title.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const ink = range.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    return ink.left >= box.left - 1 && Math.abs(ink.right - box.right) < 2;
  }), "The Arabic title starts at the right edge of its row");
  await row.click();
  const heading = articles.locator("h2");
  await expect(heading).toHaveText(directionTitle);
  await expect(heading).toHaveCSS("direction", "rtl");
  await expect(heading).toBeFocused();
  await expect(articles.getByText(directionUrl, { exact: true })).toHaveCSS("direction", "ltr");
  const body = articles.locator(".article-text");
  await expect(body).toHaveText(directionText);
  assert.equal(await body.textContent(), directionText);
  await expect(body).toHaveCSS("unicode-bidi", "plaintext");
  // The three numbered paragraphs align from their own first strong character.
  // A single text node keeps selections and saved source offsets in source order.
  const paragraphs = await body.evaluate((node) => {
    if (node.childNodes.length !== 1 || node.firstChild.nodeType !== Node.TEXT_NODE)
      throw Error("Article text must remain one text node");
    const text = node.firstChild;
    const outer = node.getBoundingClientRect();
    const range = document.createRange();
    const rectangles = text.data.split("\n\n").slice(0, 3).map((paragraph) => {
      const start = text.data.indexOf(paragraph);
      range.setStart(text, start);
      range.setEnd(text, start + paragraph.length);
      // WebKit can include a zero-width rectangle on the preceding blank line.
      const glyphRects = [...range.getClientRects()].filter((rect) => rect.width > 0);
      if (!glyphRects.length) throw Error("Expected visible paragraph glyphs");
      const numberStart = start + paragraph.length - 3;
      const characterLeft = (index) => {
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        return range.getBoundingClientRect().left;
      };
      return {
        left: Math.min(...glyphRects.map((rect) => rect.left)) - outer.left,
        right: outer.right - Math.max(...glyphRects.map((rect) => rect.right)),
        numbersLtr: characterLeft(numberStart) < characterLeft(numberStart + 2),
      };
    });
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const selected = selection.toString();
    selection.removeAllRanges();
    if (selected !== text.data) throw Error("Selection changed the article text");
    return rectangles;
  });
  assert.ok(paragraphs[0].right < 2 && paragraphs[0].left > 10);
  assert.ok(paragraphs[1].left < 2 && paragraphs[1].right > 10);
  assert.ok(paragraphs[2].right < 2 && paragraphs[2].left > 10);
  assert.ok(paragraphs.every((paragraph) => paragraph.numbersLtr));
  await page.emulateMedia({ media: "print" });
  await expect(body).toHaveCSS("unicode-bidi", "plaintext");
  await expect(body).toHaveCSS("white-space", "pre-wrap");
  await page.emulateMedia({ media: null });
  await checkPacedDirection(page, body, expect);
  const viewport = page.viewportSize();
  const summary = page.getByText("Reading style", { exact: true });
  await summary.click();
  const select = page.locator("#article-style-size");
  const previousSize = await select.inputValue();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 740 });
    for (const [choice, label] of textSizes) {
      await select.selectOption(choice);
      const { clientWidth, scrollWidth } = await body.evaluate((node) => ({
        clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
      }));
      assert.ok(scrollWidth <= clientWidth,
        `${label} at ${width}px: article width ${clientWidth}, scroll width ${scrollWidth}`);
    }
    assert.equal(await body.textContent(), directionText);
  }
  await select.selectOption(previousSize);
  await page.setViewportSize(viewport);
  await summary.click();
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await expect(row).toBeFocused();
}

// Exercise the shipped reader against synthetic same-origin session and feed replies.
export async function checkArticleDownload({
  page,
  context,
  chromium,
  origin,
  expect,
  confirmed,
  setArticleService,
  tabKey,
}) {
  const record = confirmed.payload.Changes.changes[0];
  const destination = {
    server: "server:550e8400-e29b-41d4-a716-446655440000",
    account: "account:550e8400-e29b-41d4-a716-446655440000",
    library: "library:550e8400-e29b-41d4-a716-446655440000",
  };
  const identity = {
    ...destination,
    device: "device:550e8400-e29b-41d4-a716-446655440001",
    epoch: "incarnation:550e8400-e29b-41d4-a716-446655440000",
  };
  const item = record.effect.item;
  const text =
    "Downloaded article 雪 😀\nLiteral <b>text</b>\n" +
    repeatedLine.repeat(140);
  const secondText = text + `\n${longWord}\nUnique greenhouse CAFÉ lantern.`;
  const stream = "synthetic-feed";
  const pageFrame = (start, cursor, events, high_water = 5) => ({
    version: 2,
    destination,
    epoch: identity.epoch,
    stream,
    start,
    cursor,
    high_water,
    events,
  });
  const initial = pageFrame(0, "pending", [
    {
      position: 1,
      action: "put",
      kind: "libraries",
      id: identity.library,
      generation: 1,
      body: { id: identity.library, name: "Library" },
    },
    {
      position: 2,
      action: "put",
      kind: "items",
      id: item,
      generation: 1,
      body: { id: item, text, title: "Downloaded article handbook", url: "https://example.invalid/first" },
    },
  ]);
  const secondItem = "item:550e8400-e29b-41d4-a716-446655440099";
  const effect = { command: "Add", item: secondItem };
  const secondRecord = {
    ...record,
    position: 2,
    effect,
    outcome: {
      ...record.outcome,
      operation: "operation:550e8400-e29b-41d4-a716-446655440099",
      payload_hash: createHash("sha256")
        .update(JSON.stringify(effect))
        .digest("hex"),
    },
  };
  const next = pageFrame(2, "pending-second", [
    { position: 3, action: "typed", record },
    {
      position: 4,
      action: "put",
      kind: "items",
      id: secondItem,
      generation: 1,
      body: {
        id: secondItem,
        text: secondText,
        title: "Downloaded article handbook",
        url: "https://example.invalid/second",
      },
    },
  ]);
  const complete = pageFrame(4, "complete", [
    { position: 5, action: "typed", record: secondRecord },
  ]);
  const unsupported = pageFrame(
    5,
    "deleted",
    [{ position: 6, action: "delete", kind: "items", generation: 1, id: item }],
    6,
  );
  const lateFrame = pageFrame(5, "late", []);
  let signedIn = false;
  let selectedIdentity = identity;
  let shortContent = false;
  let online = true;
  const polls = [];
  let delayed;
  let rejectPage = false;
  let pauseSecond = true;
  const extraPages = new Map();
  let sortPending;
  const csrf = "synthetic-csrf";
  setArticleService(async (request, response) => {
    assert.equal(`http://${request.headers.host}`, origin);
    if (!online) {
      response.destroy();
      return;
    }
    if (request.url === "/v1/login") {
      assert.equal(request.method, "POST");
      assert.deepEqual(await readJson(request), { username: "synthetic-user", password: "synthetic-password" });
      signedIn = true;
      return reply(response, 200, { device: selectedIdentity.device, csrf });
    }
    if (request.url === "/v1/session") {
      assert.equal(request.method, "GET");
      return signedIn ? reply(response, 200, selectedIdentity) : reply(response, 401);
    }
    if (request.url === "/v1/logout") {
      assert.equal(request.method, "POST");
      assert.equal(request.headers["x-csrf-token"], csrf);
      signedIn = false;
      return reply(response, 200);
    }
    assert.equal(request.url, "/v2/changes");
    assert.equal(request.method, "POST");
    assert.equal(request.headers["x-csrf-token"], csrf);
    const poll = await readJson(request);
    assert.equal(poll.epoch, selectedIdentity.epoch);
    assert.equal(poll.limit, 2);
    assert.equal(signedIn, true);
    polls.push(poll);
    if (rejectPage) {
      signedIn = false;
      return reply(response, 401);
    }
    if (pauseSecond && poll.cursor === "pending-second") {
      return reply(response, 503);
    }
    const waiting = delayed;
    if (waiting) await waiting;
    if (sortPending && extraPages.has(poll.cursor)) await sortPending;
    const frame = waiting
      ? lateFrame
      : poll.cursor === null
        ? initial
        : poll.cursor === "pending"
          ? next
          : poll.cursor === "pending-second"
            ? complete
            : extraPages.get(poll.cursor) ?? unsupported;
    const { server, account, library } = selectedIdentity;
    const events = shortContent
      ? frame.events.map((event) =>
          event.kind === "items" && event.action === "put"
            ? {
                ...event,
                body: { ...event.body, text: event.id === item ? "Short article 雪" : "" },
              }
            : event,
        )
      : frame.events;
    return reply(response, 200, { ...frame, events, destination: { server, account, library } });
  });
  await page.reload();
  await expect(page.locator("#session-status")).toHaveText("Signed out.");
  const viewport = page.viewportSize();
  const picker = page.locator("#saved-account");
  const download = page.getByRole("button", { name: "Download articles" });
  const status = page.locator("#download-status");
  const articles = page.locator("#offline-articles");
  const search = articles.getByRole("searchbox", { name: "Search offline articles" });
  const results = articles.locator("li:visible");
  const order = articles.getByRole("combobox", { name: "Order articles" });
  const titles = results.locator("strong");
  const submitSearch = async (query) => {
    await search.fill(query);
    await search.press("Enter");
  };
  await page.getByLabel("Username").fill("synthetic-user");
  await page.getByLabel("Password").fill("synthetic-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(download).toBeEnabled();
  const appearance = page.getByLabel("Appearance");
  await page.emulateMedia({ colorScheme: "light" });
  await appearance.selectOption("dark");
  await checkPalette(page, expect, "dark", "dark");
  await page.setViewportSize({ width: 320, height: 640 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.setViewportSize(viewport);
  await expect(articles).toContainText("No offline articles");
  await expect(articles).toContainText("0 confirmed articles.");
  await expect(order).toHaveValue("recent");
  await order.selectOption("recorded");
  await expect(order).toHaveValue("recorded");
  const libraryContrast = [
    ["#saved-account", "#saved-account"],
    ["#saved-account", ".library-picker", "borderTopColor"],
    ["#download-articles", "#download-articles"],
    ["#replica-status", ".confirmed-panel"],
    ["#offline-articles input", "#offline-articles input"],
    ["#offline-articles input", "#offline-articles", "borderTopColor"],
    ["#offline-articles select", "#offline-articles select"],
    ["#offline-articles select", "#offline-articles", "borderTopColor"],
  ];
  await checkContrast(page, libraryContrast);
  await appearance.selectOption("light");
  await checkPalette(page, expect, "light", "light");
  await checkContrast(page, libraryContrast);
  await appearance.selectOption("dark");
  assert.equal(polls.length, 0);
  const otherTab = await context.newPage();
  await otherTab.goto(page.url());
  await otherTab.getByRole("button", { name: "Download articles" }).click();
  await expect(otherTab.locator("#download-status")).toContainText("Saved articles are retained");
  await otherTab.close();
  await expect(articles).toContainText("No offline articles");
  await submitSearch('"article handbook"');
  await expect(results).toHaveCount(1);
  await expect(articles).toContainText("1 matching article.");
  await submitSearch('"café lantern"');
  await expect(articles).toContainText("No matching offline articles.");
  await expect(results).toHaveCount(0);
  pauseSecond = false;
  await order.selectOption("recent");
  await download.click();
  await expect(status).toHaveText("Available articles downloaded.");
  await expect(results).toHaveCount(1);
  const secondRow = articles.getByRole("button", { name: /example\.invalid\/second/u });
  await secondRow.focus();
  await page.keyboard.press("Enter");
  await expect(articles.locator(".article-text")).toHaveText(secondText);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await expect(secondRow).toBeFocused();
  await expect(results).toHaveCount(1);
  await search.selectText();
  await search.press("Backspace");
  await expect(search).toHaveValue("");
  await expect(results).toHaveCount(2);
  await submitSearch('"article handbook"');
  await expect(results).toHaveCount(2);
  await expect(articles).toContainText("2 confirmed articles.");
  await expect(articles).toContainText("2 matching articles.");
  await checkContrast(page, [
    ["#offline-articles li strong", "#offline-articles"],
    ["#offline-articles li small", "#offline-articles"],
  ]);
  await expect(results.first()).toContainText("example.invalid/second");
  await order.focus();
  await order.selectOption("title");
  await expect(results.first()).toContainText("example.invalid/first");
  await expect(order).toBeFocused();
  await submitSearch('"lantern café"');
  await expect(results).toHaveCount(0);
  await submitSearch('"unterminated');
  await expect(articles).toContainText("Invalid search");
  await articles.getByRole("button", { name: "Clear search" }).click();
  await expect(results).toHaveCount(2);
  await expect(search).toBeFocused();
  assert.deepEqual(
    polls,
    [null, "pending", "pending-second", "pending-second"].map((cursor) => ({
      epoch: identity.epoch,
      cursor,
      limit: 2,
      bounded_limit: 64,
    })),
  );
  const row = articles.getByRole("button", { name: /example\.invalid\/first/u });
  await row.click();
  await expect(articles.locator(".article-text")).toHaveText(text);
  await expect(articles.locator("h2")).toBeFocused();
  await checkArticlePalette(page, expect, "dark", "dark");
  await expect(articles.locator(".article-trash")).toBeEnabled();
  await checkContrast(page, [
    [".article-trash", "#offline-articles"],
    [".article-trash", "#offline-articles", "borderTopColor"],
  ]);
  await appearance.selectOption("system");
  await checkArticlePalette(page, expect, "system", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await checkArticlePalette(page, expect, "system", "dark");
  await appearance.selectOption("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await checkArticlePalette(page, expect, "dark", "dark");
  await articles.locator("h2").focus();
  const body = articles.getByRole("region", {
    name: "Article text",
    exact: true,
  });
  const sizeControl = articles.getByRole("button", {
    name: "Large type",
    exact: true,
  });
  const indicator = articles.locator(".article-progress");
  const estimate = articles.locator(".article-estimate");
  await expect(indicator).toHaveText("Reading progress: 0%");
  await expect(indicator).not.toHaveAttribute("aria-live");
  await expect(estimate).not.toHaveAttribute("aria-live");
  const initialTime = await currentTime(body, estimate, expect);
  await body.evaluate((node) => {
    node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
  });
  await currentProgress(body, indicator, expect);
  await expect(indicator).toHaveText(/Reading progress: (49|50)%/u);
  assert.notEqual(await currentTime(body, estimate, expect), initialTime);
  await body.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(indicator).toHaveText("Reading progress: 100%");
  await currentTime(body, estimate, expect);
  await body.evaluate((node) => {
    node.scrollTop = 0;
  });
  await expect(indicator).toHaveText("Reading progress: 0%");
  assert.equal(await currentTime(body, estimate, expect), initialTime);
  await expect(body.locator("b")).toHaveCount(0);
  await expect(body).not.toHaveAttribute("aria-live");
  const { key, anchor } = await readingPosition(
    page,
    body,
    sizeControl,
    expect,
    tabKey,
  );
  if (chromium) await checkFullscreen(page, body, { key, anchor }, text, expect);
  await textSize(page, body, sizeControl, anchor, text, expect);
  await checkTypography(page, body, anchor, expect);
  await page.getByText("Reading style", { exact: true }).click();
  await page.locator("#article-style-size").selectOption({ label: "Extra large" });
  await checkSizeChoice(page, sizeControl, "extra-large", expect);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await page.getByText("Reading style", { exact: true }).click();
  await currentProgress(body, indicator, expect);
  await currentTime(body, estimate, expect);
  await download.click();
  await expect(status).toContainText("Saved articles are retained");
  await expect(articles.locator(".article-text")).toHaveText(text);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await expect(row).toBeFocused();
  await secondRow.click();
  await expect(body).toHaveText(secondText);
  await expect(sizeControl).toHaveAttribute("aria-pressed", "true");
  await checkSizeChoice(page, sizeControl, "extra-large", expect);
  await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBe(0);
  const originalViewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 640 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.ok(await body.evaluate((node) => node.scrollWidth <= node.clientWidth),
    "The long unbroken word fits the narrow reader at Extra large");
  assert.equal(await body.textContent(), secondText);
  await page.setViewportSize(originalViewport);
  await checkSavedTypography(page, body, expect);
  const extraLargeFont = await body.evaluate((node) => getComputedStyle(node).fontSize);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await row.click();
  await expect(body).toHaveText(text);
  await expect(sizeControl).toHaveAttribute("aria-pressed", "true");
  await checkSizeChoice(page, sizeControl, "extra-large", expect);
  await checkSavedTypography(page, body, expect);
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await currentProgress(body, indicator, expect);
  await currentTime(body, estimate, expect);
  online = false;
  await context.setOffline(true);
  await watchArticlePrint(page);
  await page.reload();
  await checkPalette(page, expect, "dark", "dark");
  await submitSearch("greenhouse");
  await expect(results).toHaveCount(1);
  await secondRow.focus();
  await page.keyboard.press("Enter");
  await expect(body).toHaveText(secondText);
  await checkSavedTypography(page, body, expect);
  await checkSizeChoice(page, sizeControl, "extra-large", expect);
  assert.deepEqual(page.viewportSize(), originalViewport);
  await expect(body).toHaveCSS("font-size", extraLargeFont);
  await page.getByText("Reading style", { exact: true }).click();
  await page.locator("#article-style-size").selectOption({ label: "Large" });
  await page.getByText("Reading style", { exact: true }).click();
  await checkSizeChoice(page, sizeControl, "large", expect);
  await checkArticlePalette(page, expect, "dark", "dark");
  await openExport(articles);
  const save = articles.getByRole("button", { name: "Save article JSON" });
  await save.focus();
  const downloadEvent = page.waitForEvent("download");
  await page.keyboard.press("Space");
  const exported = await downloadEvent;
  assert.equal(exported.suggestedFilename(), "openpaper-article.json");
  assert.deepEqual(JSON.parse(await readFile(await exported.path(), "utf8")), {
    version: 1,
    id: secondItem,
    title: "Downloaded article handbook",
    url: "https://example.invalid/second",
    text: secondText,
  });
  await expect(save).toBeFocused();
  await body.evaluate((node) => {
    node.scrollTop = node.scrollHeight * 0.55;
  });
  await currentProgress(body, indicator, expect);
  await expect(indicator).toHaveText(/Reading progress: [4-6][0-9]%/u);
  const beforeExport = await indicator.textContent();
  const beforeEstimate = await currentTime(body, estimate, expect);
  await checkArticleEpub(page, articles, { id: secondItem, title: "Downloaded article handbook", url: "https://example.invalid/second", text: secondText }, expect);
  await expect(indicator).toHaveText(beforeExport);
  await expect(estimate).toHaveText(beforeEstimate);
  await currentProgress(body, indicator, expect);
  const verifyInProgress = async () => {
    await articles.getByRole("button", { name: /Back to articles/u }).click();
    const filters = articles.locator(".folio-filters");
    await filters.getByRole("button", { name: "In progress" }).click();
    await expect(secondRow).toBeVisible();
    await filters.getByRole("button", { name: "All saves" }).click();
    await secondRow.click();
    await expect(body).toHaveText(secondText);
  };
  await verifyInProgress();
  await openExport(articles);
  await checkArticlePrint({ page, chromium, articles, body, text: secondText, item: secondItem, visibleAnchor, expect });
  await expect(indicator).toHaveText(beforeExport);
  await expect(estimate).toHaveText(beforeEstimate);
  await currentProgress(body, indicator, expect);
  await currentTime(body, estimate, expect);
  await expect(sizeControl).toHaveAttribute("aria-pressed", "true");
  await verifyInProgress();
  const resetAnchor = await page.evaluate(({ prefix, item }) => {
    const key = Object.keys(localStorage).find((name) => name.startsWith(prefix) && name.includes(item));
    return key ? Number(localStorage.getItem(key)) : 0;
  }, { prefix: preferencePrefix, item: secondItem });
  assert.ok(resetAnchor > 100);
  await page.locator(".article-typography summary").click();
  await page.locator("#article-style-size").selectOption({ label: "Extra large" });
  await checkSizeChoice(page, sizeControl, "extra-large", expect);
  await expect.poll(() => visibleAnchor(body, resetAnchor)).toBe(true);
  const reset = page.getByRole("button", { name: "Reset reading style" });
  await reset.focus();
  await page.keyboard.press("Space");
  await expect(reset).toBeFocused();
  await expect(body).toHaveAttribute("data-reading-font", "serif");
  await expect(body).toHaveAttribute("data-reading-spacing", "standard");
  await expect(body).toHaveAttribute("data-reading-width", "standard");
  await expect(body).toHaveAttribute("data-reading-alignment", "start");
  await expect(sizeControl).toHaveAttribute("aria-pressed", "true");
  await checkSizeChoice(page, sizeControl, "extra-large", expect);
  await expect.poll(() => visibleAnchor(body, resetAnchor)).toBe(true);
  await page.locator("#article-style-size").selectOption({ label: "Large" });
  await checkSizeChoice(page, sizeControl, "large", expect);
  await expect.poll(() => visibleAnchor(body, resetAnchor)).toBe(true);
  assert.equal(await body.textContent(), secondText);
  await checkFind(page, body, secondText, expect);
  await checkPaced({ page, body, text: secondText, expect, item: secondItem, articles, reopen: secondRow, context, chromium });
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await checkFindClosed(page, expect);
  await expect(secondRow).toBeFocused();
  await articles.getByRole("button", { name: "Clear search" }).click();
  await row.click();
  await expect(articles.locator(".article-text")).toHaveText(text);
  await checkArticleEpub(page, articles, { id: item, title: "Downloaded article handbook", url: "https://example.invalid/first", text }, expect);
  await expect(sizeControl).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => visibleAnchor(body, anchor)).toBe(true);
  await currentProgress(body, indicator, expect);
  await currentTime(body, estimate, expect);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await page.evaluate(
    ({ key, size }) => {
      localStorage.setItem(key, "corrupt");
      localStorage.setItem(size, "corrupt");
    },
    { key, size: sizePreference },
  );
  await row.click();
  await expect(body).toHaveText(text);
  await expect(sizeControl).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBe(0);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await page.evaluate(
    ({ prefix, size }) => {
      const get = Storage.prototype.getItem;
      const set = Storage.prototype.setItem;
      Storage.prototype.getItem = function (key) {
        if (key.startsWith(prefix) || key === size)
          throw new Error("Preference access denied");
        return get.call(this, key);
      };
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith(prefix) || key === size)
          throw new Error("Preference access denied");
        return set.call(this, key, value);
      };
    },
    { prefix: preferencePrefix, size: sizePreference },
  );
  await row.click();
  await expect(body).toHaveText(text);
  await expect(sizeControl).toHaveAttribute("aria-pressed", "false");
  await sizeControl.click();
  await expect(sizeControl).toHaveAttribute("aria-pressed", "true");
  await body.evaluate((node) => {
    node.scrollTop = 500;
  });
  await expect
    .poll(() => body.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await expect(row).toBeFocused();
  assert.equal(polls.length, 5);
  await context.setOffline(false);
  online = true;
  await page.reload();
  const older = "library:22222222-3333-4333-8333-444444444444";
  await page.evaluate(
    async ({ older, identity, destination }) => {
      const { openStore, commitRows } = await import("./storage.js");
      const db = await openStore("openpaper", () => {});
      try {
        await commitRows(db, ["library", older], {
          expected: 0,
          rows: [
            [
              "binding",
              JSON.stringify({
                local: older,
                remote: destination,
                device: identity.device,
                epoch: identity.epoch,
                incarnation: identity.epoch,
                last_sequence: 0,
              }),
            ],
          ],
        });
      } finally {
        db.close();
      }
    },
    { older, identity, destination },
  );
  await page.reload();
  await expect(download).toBeEnabled();
  let release;
  const pauseResponse = async () => {
    delayed = new Promise((resolve) => { release = resolve; });
    // The original asynchronous click handler owns browser-side processing and
    // publication. A completed HTTP response alone cannot establish that it ran.
    await download.evaluate((button) => {
      const handler = button.onclick;
      if (!handler) throw Error("Expected an active article download handler");
      window.pendingArticleDownload = undefined;
      button.onclick = function (event) {
        const completion = handler.call(this, event);
        if (!(completion instanceof Promise)) throw Error("Expected asynchronous article download");
        window.pendingArticleDownload = completion;
        return completion;
      };
    });
  };
  const finish = async () => {
    release();
    delayed = undefined;
    await page.evaluate(async () => {
      const completion = window.pendingArticleDownload;
      if (!(completion instanceof Promise)) throw Error("Expected a started article download");
      await completion;
    });
  };
  const activeLocal = identity.device.replace(/^device:/u, "library:");
  const checkpoint = (local) =>
    page.evaluate(
      async ({ identity, destination, local }) => {
        const { openStore, readRow } = await import("./storage.js");
        const { confirmedScope } = await import("./confirmed.js");
        const { readResources } = await import("./resources.js");
        const db = await openStore("openpaper", () => {});
        try {
          const binding = {
            local,
            remote: destination,
            device: identity.device,
            epoch: identity.epoch,
            incarnation: identity.device.replace(/^device:/u, "incarnation:"),
            last_sequence: 0,
          };
          const view = await readResources(db, binding);
          const image = await readRow(db, ["resources-v2", ...confirmedScope(binding)], "state");
          const digest = image === undefined ? null : Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", image)));
          return { view, digest };
        } finally {
          db.close();
        }
      },
      { identity, destination, local },
    );
  const cursor = async () => (await checkpoint(activeLocal)).view.cursor;
  const originalCheckpoint = await checkpoint(activeLocal);
  const olderCheckpoint = await checkpoint(older);
  assert.equal(originalCheckpoint.view.cursor, "complete");
  assert.equal(olderCheckpoint.view.cursor, null);
  await pauseResponse();
  await download.click();
  await expect.poll(() => polls.length).toBe(6);
  await secondRow.click();
  await expect(body).toHaveText(secondText);
  const paced = await switchPacedReplica({ page, expect, picker, active: activeLocal, older, item: secondItem, text: secondText });
  await expect(download).toBeDisabled();
  await expect(articles).toContainText("No offline articles");
  await submitSearch("greenhouse");
  await expect(articles).toContainText("No matching offline articles.");
  await finish();
  await expect(status).toHaveText("");
  await expect(picker).toHaveValue(older);
  await expect(download).toBeDisabled();
  await expect(articles).toContainText("No matching offline articles.");
  assert.deepEqual(await checkpoint(activeLocal), originalCheckpoint);
  assert.deepEqual(await checkpoint(older), olderCheckpoint);
  await picker.selectOption(activeLocal);
  await secondRow.click();
  await expect(body).toHaveText(secondText);
  const resumedPace = articles.locator(".article-pace");
  await resumedPace.locator("summary").click();
  await expect(resumedPace.locator(".article-pace-word")).toHaveText(paced.displayed);
  await expect(resumedPace.getByRole("button", { name: "Play" })).toBeVisible();
  await page.waitForTimeout(650);
  await expect(resumedPace.locator(".article-pace-word")).toHaveText(paced.displayed);
  assert.deepEqual(await paced.positions(), paced.expected);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await row.click();
  await expect(articles.locator(".article-text")).toHaveText(text);
  await pauseResponse();
  await download.click();
  await expect.poll(() => polls.length).toBe(7);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(articles).toHaveCount(0);
  await finish();
  await expect(articles).toHaveCount(0);
  await expect(page.locator("#session-status")).toHaveText("Signed out.");
  assert.deepEqual(await checkpoint(activeLocal), originalCheckpoint);
  assert.deepEqual(await checkpoint(older), olderCheckpoint);
  const login = async () => {
    await page.getByLabel("Username").fill("synthetic-user");
    await page.getByLabel("Password").fill("synthetic-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(download).toBeEnabled();
  };
  await login();
  rejectPage = true;
  await download.click();
  await expect(page.locator("#session-status")).toHaveText("Signed out.");
  await expect(articles).toHaveCount(0);
  assert.equal(await cursor(), "complete");
  rejectPage = false;
  await login();
  signedIn = false;
  const calls = polls.length;
  await download.click();
  await expect(page.locator("#session-status")).toHaveText("Signed out.");
  await expect(articles).toHaveCount(0);
  assert.equal(polls.length, calls);
  // A different signed-in account downloads the same item and exact text.
  // Its reading position starts at the beginning despite the first account's saved anchor.
  await page.evaluate(
    ({ key, anchor }) => localStorage.setItem(key, String(anchor)),
    { key, anchor },
  );
  selectedIdentity = {
    ...identity,
    account: "account:550e8400-e29b-41d4-a716-446655440009",
    device: "device:550e8400-e29b-41d4-a716-446655440009",
  };
  await login();
  await submitSearch("greenhouse");
  await expect(articles).toContainText("No matching offline articles.");
  await expect(results).toHaveCount(0);
  await articles.getByRole("button", { name: "Clear search" }).click();
  await download.click();
  await expect(status).toHaveText("Available articles downloaded.");
  await row.click();
  await expect(body).toHaveText(text);
  await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBe(0);
  await expect(indicator).toHaveText("Reading progress: 0%");
  assert.equal(await currentTime(body, estimate, expect), initialTime);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await expect(order).toHaveValue("recent");
  await expect(results.first()).toContainText("example.invalid/second");
  await order.selectOption("title");
  const leadingBom = "\uFEFF alpha \u0085";
  const leadingNel = "\u0085ALPHA\uFEFF";
  const additions = ["zebra", null, leadingBom, leadingNel, "  ", "\uFEFF", "\u0085"];
  let previous = "complete";
  for (const [index, title] of additions.entries()) {
    const suffix = String(index + 110).padStart(12, "0");
    const id = "item:550e8400-e29b-41d4-a716-" + suffix;
    const command = { command: "Add", item: id };
    const nextCursor = `sort-${String(index)}`;
    const typed = {
      ...record,
      position: index + 3,
      effect: command,
      outcome: {
        ...record.outcome,
        operation: "operation:550e8400-e29b-41d4-a716-" + suffix,
        payload_hash: createHash("sha256").update(JSON.stringify(command)).digest("hex"),
      },
    };
    const start = 5 + index * 2;
    extraPages.set(previous, pageFrame(start, nextCursor, [
      { position: start + 1, action: "put", kind: "items", id, generation: 1, body: { id, text: index === 0 ? "Sort fixture\u000b" : "Sort fixture", title, url: `https://example.invalid/${suffix}` } },
      { position: start + 2, action: "typed", record: typed },
    ], 5 + additions.length * 2));
    previous = nextCursor;
  }
  let releaseSort;
  sortPending = new Promise((resolve) => {
    releaseSort = resolve;
  });
  const pollCount = polls.length;
  await download.click();
  await expect.poll(() => polls.length).toBe(pollCount + 1);
  await row.focus();
  releaseSort();
  sortPending = undefined;
  await expect(status).toHaveText("Available articles downloaded.");
  await expect(articles).toContainText("9 confirmed articles.");
  await expect(articles).toContainText("Row numbers show recorded order.");
  await expect(row).toBeFocused();
  await expect(titles).toHaveText([
    leadingBom, leadingNel, "Downloaded article handbook", "Downloaded article handbook", "zebra", "Untitled article", "Untitled article", "Untitled article", "Untitled article",
  ]);
  await expect(results.locator(".folio-ordinal")).toHaveText(["05", "06", "01", "02", "03", "04", "07", "08", "09"]);
  await expect(results.locator(".folio-excerpt")).toHaveCount(9);
  await expect(results.nth(2)).toContainText("example.invalid/first");
  await expect(results.nth(3)).toContainText("example.invalid/second");
  await expect(results.nth(5)).toContainText("000000000111");
  await expect(results.nth(6)).toContainText("000000000114");
  await expect(results.nth(7)).toContainText("000000000115");
  await expect(results.nth(8)).toContainText("000000000116");
  for (const suffix of ["115", "116"]) {
    const untitledRow = articles.getByRole("button", { name: new RegExp(`000000000${suffix}`, "u") });
    await untitledRow.click();
    await expect(articles.getByRole("heading", { name: "Untitled article" })).toBeVisible();
    await expect(indicator).toHaveText("Reading progress: 100%");
    await articles.getByRole("button", { name: /Back to articles/u }).click();
    await expect(untitledRow).toBeFocused();
  }
  for (const suffix of ["112", "113"]) {
    const titledRow = articles.getByRole("button", { name: new RegExp(`000000000${suffix}`, "u") });
    const captured = suffix === "112" ? leadingBom : leadingNel;
    await titledRow.click();
    await expect(articles.locator("h2")).toHaveText(captured);
    await articles.getByRole("button", { name: /Back to articles/u }).click();
    await expect(titledRow).toBeFocused();
  }
  await submitSearch("fixture");
  await expect(titles).toHaveText([leadingBom, leadingNel, "zebra", "Untitled article", "Untitled article", "Untitled article", "Untitled article"]);
  await expect(articles).toContainText("9 confirmed articles.");
  await expect(articles).toContainText("7 matching articles.");
  await order.selectOption("recorded");
  await expect(titles).toHaveText(["zebra", "Untitled article", leadingBom, leadingNel, "Untitled article", "Untitled article", "Untitled article"]);
  await order.selectOption("recent");
  await expect(titles).toHaveText(["Untitled article", "Untitled article", "Untitled article", leadingNel, leadingBom, "Untitled article", "zebra"]);
  await articles.getByRole("button", { name: "Clear search" }).click();
  await expect(results).toHaveCount(9);
  await expect(results.first()).toContainText("000000000116");
  await expect(search).toBeFocused();
  await context.setOffline(true);
  await results.first().click();
  await checkArticleEpub(page, articles, { id: "item:550e8400-e29b-41d4-a716-000000000116", title: "Untitled article", url: "https://example.invalid/000000000116", text: "Sort fixture" }, expect);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await articles.getByRole("button", { name: /zebra/u }).click();
  await openExport(articles);
  const refusedEpub = articles.getByRole("button", { name: "Save EPUB" });
  await refusedEpub.focus();
  await page.keyboard.press("Space");
  await expect(articles.getByRole("status", { name: "Article actions" })).toHaveText("Unable to save this article as EPUB. Some characters cannot be represented in EPUB.");
  await expect(refusedEpub).toBeFocused();
  await context.setOffline(false);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  const emptyItem = "item:550e8400-e29b-41d4-a716-000000000117";
  const emptyEffect = { command: "Add", item: emptyItem };
  const emptyRecord = {
    ...record,
    position: additions.length + 3,
    effect: emptyEffect,
    outcome: {
      ...record.outcome,
      operation: "operation:550e8400-e29b-41d4-a716-000000000117",
      payload_hash: createHash("sha256").update(JSON.stringify(emptyEffect)).digest("hex"),
    },
  };
  const emptyStart = 5 + additions.length * 2;
  extraPages.set(previous, pageFrame(emptyStart, "empty-article", [
    { position: emptyStart + 1, action: "put", kind: "items", id: emptyItem, generation: 1, body: { id: emptyItem, text: "", title: "Empty article" } },
    { position: emptyStart + 2, action: "typed", record: emptyRecord },
  ], emptyStart + 2));
  await download.click();
  await expect(status).toHaveText("Available articles downloaded.");
  await expect(results).toHaveCount(10);
  await context.setOffline(true);
  await articles.getByRole("button", { name: /Empty article/u }).click();
  await expect(body).toHaveText("");
  await checkArticleEpub(page, articles, { id: emptyItem, title: "Empty article", url: null, text: "" }, expect);
  await expect(indicator).toHaveText("Reading progress: No text");
  await expect(estimate).toHaveText("Estimated time from here: No words to estimate");
  await expect(articles.locator(".article-pace")).toHaveCount(0);
  await context.setOffline(false);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  const directionItem = "item:550e8400-e29b-41d4-a716-000000000118";
  const directionEffect = { command: "Add", item: directionItem };
  const directionRecord = {
    ...record,
    position: emptyRecord.position + 1,
    effect: directionEffect,
    outcome: {
      ...record.outcome,
      operation: "operation:550e8400-e29b-41d4-a716-000000000118",
      payload_hash: createHash("sha256").update(JSON.stringify(directionEffect)).digest("hex"),
    },
  };
  extraPages.set("empty-article", pageFrame(emptyStart + 2, "rtl-article", [
    { position: emptyStart + 3, action: "put", kind: "items", id: directionItem, generation: 1, body: { id: directionItem, text: directionText, title: directionTitle, url: directionUrl } },
    { position: emptyStart + 4, action: "typed", record: directionRecord },
  ], emptyStart + 4));
  await download.click();
  await expect(status).toHaveText("Available articles downloaded.");
  await expect(results).toHaveCount(11);
  await context.setOffline(true);
  await checkArticleDirection({ articles, expect, page });
  await context.setOffline(false);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(articles).toHaveCount(0);
  selectedIdentity = {
    ...identity,
    account: "account:550e8400-e29b-41d4-a716-446655440010",
    device: "device:550e8400-e29b-41d4-a716-446655440010",
  };
  shortContent = true;
  await login();
  await download.click();
  await expect(status).toHaveText("Available articles downloaded.");
  await row.click();
  await expect(body).toHaveText("Short article 雪");
  await expect(indicator).toHaveText("Reading progress: 100%");
  await expect(estimate).toHaveText("Estimated time from here: under 1 min (200 words/min)");
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await secondRow.click();
  await expect(body).toHaveText("");
  await expect(indicator).toHaveText("Reading progress: No text");
  await expect(estimate).toHaveText("Estimated time from here: No words to estimate");
  await page.evaluate(() => localStorage.clear());
  setArticleService(undefined);
}
