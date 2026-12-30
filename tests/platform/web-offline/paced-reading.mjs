import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkContrast } from "./appearance.mjs";

export const longWord = "W".repeat(512);

const rateKey = "openpaper:browser:reading-pace:1";

// Find has just selected the third word from the end of the offline article.
// Use the actual Rust cursor, a short full playback, then manual navigation.
export async function checkPaced({ page, body, text, expect, item, articles, reopen, context, chromium }) {
  const panel = page.locator(".article-pace");
  const summary = panel.locator("summary");
  const word = panel.locator(".article-pace-word");
  const progress = panel.locator(".article-pace-progress");
  const rate = panel.getByLabel("Words per minute");
  const play = panel.getByRole("button", { name: /^(Play|Pause)$/u });
  const next = panel.getByRole("button", { name: "Next word" });
  const previous = panel.getByRole("button", { name: "Previous word" });
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(panel).toHaveAttribute("open", "");
  await expect(page.locator(".article-find")).not.toHaveAttribute("open");
  await expect(word).toHaveText("greenhouse");
  await expect(play).toHaveText("Play");
  await expect(rate).toHaveValue("300");
  await checkFocusedViewport(page, expect);
  await checkDeferredToggleFocus(page);
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(word).toHaveText("greenhouse");
  await checkFocusedViewport(page, expect);
  const focusedScroll = await page.evaluate(() => scrollY);
  const position = /^Word (\d+) of (\d+)$/u.exec(await progress.textContent());
  assert.ok(position);
  const size = Number(position[2]);
  assert.equal(Number(position[1]), size - 2);
  await next.click();
  await expect(word).toHaveText("CAFÉ");
  await previous.click();
  await expect(word).toHaveText("greenhouse");
  await rate.selectOption("600");
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), rateKey), "600");
  await play.focus();
  await page.keyboard.press("Space");
  await expect(word).toHaveText("lantern.");
  await expect(progress).toHaveText(`Word ${size} of ${size}`);
  await expect(play).toHaveText("Play");
  await expect(play).toBeFocused();
  assert.equal(await page.evaluate(() => scrollY), focusedScroll);
  await expect(next).toHaveAttribute("aria-disabled", "true");
  const lastOffset = Array.from(text.slice(0, text.indexOf("lantern"))).length;
  const saved = () => page.evaluate((id) => {
    const key = Object.keys(localStorage).find((name) => name.startsWith("openpaper:browser:position:1:") && name.includes(id));
    return key ? Number(localStorage.getItem(key)) : null;
  }, item);
  await expect.poll(saved).toBe(lastOffset);
  await expect.poll(() => body.evaluate((node) =>
    Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop),
  )).toBeLessThanOrEqual(1);
  await summary.click();
  await expect(word).toHaveText("");
  await summary.click();
  await expect(word).toHaveText("lantern.");
  await expect(play).toHaveText("Play");
  await expect(rate).toHaveValue("600");
  await panel.getByRole("button", { name: "Restart" }).click();
  await expect(word).toHaveText("Downloaded");
  await expect(previous).toHaveAttribute("aria-disabled", "true");
  await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBe(0);
  await expect.poll(saved).toBe(0);
  await rate.selectOption("100");
  await body.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await expect.poll(saved).toBeGreaterThan(100);
  await play.click();
  await expect(play).toHaveText("Pause");
  await expect(word).not.toHaveText("Downloaded");
  await play.click();
  await panel.getByRole("button", { name: "Restart" }).click();
  await expect(word).toHaveText("Downloaded");
  await expect.poll(saved).toBe(0);
  await rate.selectOption("600");
  await play.click();
  await expect(play).toHaveText("Pause");
  await expect(progress).not.toHaveText(`Word 1 of ${size}`);
  await rate.selectOption("100");
  await expect(play).toHaveText("Pause");
  await play.click();
  await expect(play).toHaveText("Play");
  const held = await progress.textContent();
  const original = page.viewportSize();
  for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 844 }]) {
    await summary.click();
    await expect(panel).not.toHaveAttribute("open");
    await expect(summary).toBeFocused();
    await expect(page.locator(".article-find")).toBeInViewport();
    await page.setViewportSize(viewport);
    await summary.click();
    await expect(progress).toHaveText(held);
    await checkFocusedViewport(page, expect);
    await checkBounds(page, panel, viewport.width);
  }
  await expect(progress).toHaveText(held);
  await page.setViewportSize(original);
  await checkCoalescedClose(page, panel, play, expect);
  await play.click();
  await expect(play).toHaveText("Pause");
  await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  await expect(play).toHaveText("Play");
  const printAnchor = await saved();
  const printWord = await word.textContent();
  await page.emulateMedia({ media: "print" });
  await expect(panel).toBeHidden();
  assert.ok((await page.locator("body").innerText()).trim().endsWith(text.trim()));
  await page.emulateMedia({ media: "screen" });
  await expect(word).toHaveText(printWord);
  await expect(play).toHaveText("Play");
  await expect.poll(saved).toBe(printAnchor);

  const find = page.locator(".article-find");
  await play.click();
  await expect(play).toHaveText("Pause");
  await find.locator("summary").click();
  await expect(panel).not.toHaveAttribute("open");
  await expect(panel.locator(".article-pace-controls button").first()).toHaveText("Play");
  await expect(word).toHaveText("");
  const query = find.getByLabel("Word or phrase");
  await query.fill(longWord);
  await query.press("Enter");
  await expect(find.locator("output")).toHaveText("Match 1 of 1");
  await summary.click();
  await expect(word).toHaveText(longWord);
  await expect(find).not.toHaveAttribute("open");
  await expect(play).toHaveText("Play");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
  await checkBounds(page, panel, 320);
  assert.ok(await word.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await page.setViewportSize({ width: 320, height: 300 });
  const settings = page.getByRole("heading", { name: "Library settings" });
  await rate.focus();
  await expect(rate).toBeInViewport();
  await settings.scrollIntoViewIfNeeded();
  await expect(settings).toBeInViewport();
  await word.focus();
  await expect(word).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(summary).toBeFocused();
  await expect(panel).not.toHaveAttribute("open");
  await expect(summary).toBeInViewport();
  await expect(page.locator(".article-find")).toBeInViewport();
  await page.locator(".article-size").scrollIntoViewIfNeeded();
  await expect(page.locator(".article-size")).toBeInViewport();
  await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 390, height: 640 });
  if (chromium) await touchOpen(context, page, summary);
  else await summary.click();
  await expect(panel).toHaveAttribute("open", "");
  await expect(word).toHaveText(longWord);
  await expect(play).toHaveText("Play");
  const appearance = page.getByLabel("Appearance");
  for (const theme of ["light", "dark"]) {
    await appearance.selectOption(theme);
    await checkContrast(page, [
      [".article-pace-word", ".article-pace-fields"],
      [".article-pace-progress", ".article-pace-fields"],
      [".article-pace-controls button:first-child", ".article-pace-controls button:first-child"],
    ]);
  }
  await page.setViewportSize(original);
  await panel.getByRole("button", { name: "Restart" }).click();
  await rate.selectOption("100");
  await play.click();
  await expect(play).toHaveText("Pause");
  await expect(progress).not.toHaveText(`Word 1 of ${size}`);
  await articles.getByRole("button", { name: /Back to articles/u }).click();
  await expect(panel).toHaveCount(0);
  await expect(reopen).toBeFocused();
  const leftAt = await saved();
  assert.ok(leftAt > 0);
  await reopen.click();
  await expect(body).toHaveText(text);
  await expect(summary).toBeVisible();
  await expect(panel).not.toHaveAttribute("open");
  await summary.click();
  await expect(play).toHaveText("Play");
  await expect(rate).toHaveValue("100");
  await expect(word).not.toHaveText("");
  const resumedWord = await word.textContent();
  assert.ok(resumedWord && resumedWord !== "Downloaded");
  await expect.poll(saved).toBe(leftAt);
  // One full selected interval without an explicit Play detects stale playback.
  await page.waitForTimeout(650);
  await expect(word).toHaveText(resumedWord);
  await expect.poll(saved).toBe(leftAt);
  await summary.click();
  await expect(word).toHaveText("");
  assert.equal(await body.textContent(), text);
  assert.equal(await body.evaluate((node) => node.childNodes.length), 1);
}

// Change replicas in the same observer turn as the first automatic word advance.
export async function switchPacedReplica({ page, expect, picker, active, older, item, text }) {
  const panel = page.locator(".article-pace");
  const word = panel.locator(".article-pace-word");
  await panel.locator("summary").click();
  await panel.getByRole("button", { name: "Restart" }).click();
  await expect(word).toHaveText("Downloaded");
  await panel.getByLabel("Words per minute").selectOption("100");
  const prefix = "openpaper:browser:position:1:";
  const positions = () => page.evaluate((prefix) => Object.fromEntries(
    Object.entries(localStorage).filter(([key]) => key.startsWith(prefix)),
  ), prefix);
  const before = await positions();
  const revision = createHash("sha256").update(text).digest("hex");
  const key = Object.keys(before).find((name) => {
    const scope = JSON.parse(name.slice(prefix.length));
    return scope[1] === active && scope.at(-2) === item && scope.at(-1) === revision;
  });
  assert.ok(key);
  assert.equal(before[key], "0");
  const displayed = await picker.evaluate((picker, older) => new Promise((resolve, reject) => {
    const pace = document.querySelector(".article-pace");
    const word = pace.querySelector(".article-pace-word");
    const play = pace.querySelector(".article-pace-controls button");
    const observer = new MutationObserver(() => {
      observer.disconnect();
      clearTimeout(timeout);
      const displayed = word.textContent;
      picker.value = older;
      picker.dispatchEvent(new Event("change"));
      resolve(displayed);
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(Error("Paced word did not advance"));
    }, 3000);
    observer.observe(word, { childList: true });
    play.click();
  }), older);
  assert.equal(displayed, "article");
  const expected = { ...before, [key]: String(Array.from(text.slice(0, text.indexOf("article"))).length) };
  await expect(panel).toHaveCount(0);
  await expect.poll(positions).toEqual(expected);
  return { displayed, positions, expected };
}

async function checkDeferredToggleFocus(page) {
  for (const action of ["summary", "summary", "Escape"]) {
    const outcome = await page.evaluate(async (action) => {
      const pace = document.querySelector(".article-pace");
      const summary = pace.querySelector("summary");
      const word = pace.querySelector(".article-pace-word");
      const other = document.querySelector(".article-size");
      const toggled = new Promise((resolve) => pace.addEventListener("toggle", resolve, { once: true }));
      if (action === "Escape") {
        word.focus();
        word.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      } else {
        summary.focus();
        summary.click();
      }
      other.focus();
      other.scrollIntoView({ block: "center", behavior: "instant" });
      const before = scrollY;
      await toggled;
      return { focused: document.activeElement === other, stationary: scrollY === before };
    }, action);
    assert.deepEqual(outcome, { focused: true, stationary: true }, `Intervening focus before ${action} toggle`);
  }
}

async function checkFocusedViewport(page, expect) {
  await expect.poll(() => page.evaluate(() => {
    const viewport = document.documentElement.clientHeight;
    const visible = (node) => {
      const box = node.getBoundingClientRect();
      return box.height > 0 && box.top < viewport && box.bottom > 0;
    };
    const controls = document.querySelectorAll(".article-pace summary, .article-pace-word, .article-pace-progress, .article-pace button, .article-pace select");
    const offscreen = [...controls].filter((node) => {
      const box = node.getBoundingClientRect();
      return box.top < -1 || box.bottom > viewport + 1 || !visible(node);
    }).map((node) => node.textContent);
    const unrelated = document.querySelectorAll(".article-text, .article-size, .article-export, .article-find, .article-placement, .article-trash, #library-settings");
    return { offscreen, unrelated: [...unrelated].filter(visible).map((node) => node.className || node.id) };
  })).toEqual({ offscreen: [], unrelated: [] });
}

async function checkCoalescedClose(page, panel, play, expect) {
  await play.click();
  await expect(play).toHaveText("Pause");
  await page.evaluate(() => {
    const pace = document.querySelector(".article-pace");
    pace.open = false;
    pace.open = true;
  });
  await expect(panel).toHaveAttribute("open", "");
  await expect(play).toHaveText("Play");
  await play.click();
  await expect(play).toHaveText("Pause");
  await page.evaluate(() => {
    document.querySelector(".article-find").open = true;
    document.querySelector(".article-pace").open = true;
  });
  await expect(panel).toHaveAttribute("open", "");
  await expect(page.locator(".article-find")).not.toHaveAttribute("open");
  await expect(play).toHaveText("Play");
}

async function checkBounds(page, panel, width) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  for (const control of await panel.locator("summary, button, select").all()) {
    const box = await control.boundingBox();
    const target = await control.evaluate((node) => ({
      name: node.tagName === "SELECT" ? "Words per minute" : node.textContent,
      minHeight: getComputedStyle(node).minHeight,
      fontSize: getComputedStyle(node).fontSize,
    }));
    assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.height >= 44,
      `Paced target at ${width}px: ${JSON.stringify({ target, box })}`);
  }
}

// Exercise a real touch activation in Chromium's narrow viewport.
async function touchOpen(context, page, summary) {
  await summary.scrollIntoViewIfNeeded();
  const box = await summary.boundingBox();
  assert.ok(box);
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const session = await context.newCDPSession(page);
  try {
    await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await session.detach();
  }
}

export async function checkPacedDirection(page, body, expect) {
  const panel = page.locator(".article-pace");
  const word = panel.locator(".article-pace-word");
  const original = await body.textContent();
  await panel.locator("summary").click();
  await expect(word).toHaveText("مرحبا");
  await expect(word).toHaveCSS("direction", "rtl");
  const next = panel.getByRole("button", { name: "Next word" });
  await next.click();
  await expect(word).toHaveText("بالعالم");
  await next.click();
  await next.click();
  await expect(word).toHaveText("English");
  await expect(word).toHaveCSS("direction", "ltr");
  assert.equal(await body.textContent(), original);
  await panel.locator("summary").click();
}
