import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import process from "node:process";
import { after, before, test } from "node:test";
import { chromium } from "../../../browser/glue/node_modules/playwright/index.mjs";

const glue = new URL("../../../browser/glue/", import.meta.url);
const origin = "https://folio.invalid";
const sample = "🌿 <one>. שלום.";
const second = "שלום.";
let browser;

before(async () => {
  browser = await chromium.launch({
    executablePath: process.env.OPENPAPER_CHROMIUM,
    args: [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
  });
});
after(async () => {
  await browser?.close();
});

async function setup(t, options = {}) {
  const page = await browser.newPage({ viewport: { width: 320, height: 600 } });
  t.after(() => page.close());
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><main id="offline-articles"><div class="folio-reader"><div class="article-text" tabindex="0"></div><details class="article-find"></details><details class="article-pace"></details><button id="editor">Editor</button></div></main>',
      });
    if (
      !/^\/(?:article-summary(?:-[a-z-]+)?|article-search-client|reading-geometry)$/.test(
        url.pathname,
      )
    )
      return route.abort();
    const source = await readFile(
      new URL("src" + url.pathname + ".ts", glue),
      "utf8",
    ).catch(() => undefined);
    if (source === undefined) return route.abort();
    return route.fulfill({
      contentType: "text/javascript",
      body: stripTypeScriptTypes(source),
    });
  });
  await page.goto(origin);
  for (const name of [
    "reader",
    "articles",
    "folio-library",
    "folio-reader",
    "folio-notes",
  ]) {
    await page.addStyleTag({
      content: await readFile(new URL(name + ".css", glue), "utf8"),
    });
  }
  await page.evaluate(
    async ({ sample, options }) => {
      const { mountArticleSummary } = await import("/article-summary");
      const { textGeometry } = await import("/reading-geometry");
      const state = (window.probe = {
        workers: [],
        seeks: [],
        saves: [],
        active: true,
      });
      window.Worker = class {
        constructor() {
          state.workers.push(this);
        }
        postMessage(text) {
          this.text = text;
        }
        terminate() {
          this.terminated = true;
        }
      };
      if (options.fallback) window.Highlight = undefined;
      const host = document.querySelector(".folio-reader");
      const body = host.querySelector(".article-text");
      body.textContent = sample;
      const geometry = textGeometry(body.firstChild);
      const selection = document.getSelection();
      selection.addRange(geometry.span(0, 1));
      state.stop = mountArticleSummary({
        host,
        body,
        current: () => state.active,
        navigation: {
          text: sample,
          span: geometry.span,
          current: () => 0,
          seek: (offset) => state.seeks.push(offset),
        },
        save: options.save
          ? (passage, action) => {
              state.saves.push({ passage, action });
              if (action === "note") document.querySelector("#editor").focus();
              return new Promise((resolve, reject) => {
                state.saved = resolve;
                state.failed = reject;
              });
            }
          : undefined,
      });
    },
    { sample, options },
  );
  return page;
}

async function reply(page, index, pairs) {
  await page.waitForFunction((i) => window.probe.workers.length > i, index);
  await page.evaluate(
    ({ index, pairs }) => {
      window.probe.workers[index].onmessage({
        data: { ok: true, result: Uint32Array.from(pairs) },
      });
    },
    { index, pairs },
  );
}

const toggle = (page) => page.locator(".article-summary > summary");
const action = (page, name) => page.getByRole("button", { name, exact: true });
const quote = (page) => page.locator(".article-summary blockquote");
const state = (page) =>
  page.evaluate(() => ({
    seeks: window.probe.seeks,
    saves: window.probe.saves,
    selected: String(getSelection()),
    text: document.querySelector(".article-text").textContent,
    marks: [...CSS.highlights.keys()],
  }));

test("ranks literal scalar spans, preserves reading on open and mark, and jumps only on request", async (t) => {
  const page = await setup(t);
  assert.equal(await toggle(page).textContent(), "Summary");
  assert.equal(
    await page.locator(".article-pace + .article-summary").count(),
    1,
  );
  assert.equal(await page.evaluate(() => window.probe.workers.length), 0);
  await toggle(page).focus();
  await page.keyboard.press("Enter");
  await reply(page, 0, [9, 14, 0, 8]);
  assert.deepEqual(await quote(page).allTextContents(), [second, "🌿 <one>."]);
  assert.equal(await quote(page).first().getAttribute("dir"), "auto");
  assert.equal(await action(page, "Highlight").count(), 0);
  await action(page, "Show in article").click();
  const name = "openpaper-summary";
  assert.deepEqual(await state(page), {
    seeks: [],
    saves: [],
    selected: "🌿",
    text: sample,
    marks: [name],
  });
  await page.keyboard.press("Escape");
  assert.equal(
    await toggle(page).evaluate((el) => el === document.activeElement),
    true,
  );
  assert.deepEqual((await state(page)).marks, [name]);
  await toggle(page).click();
  await action(page, "Show in article").click();
  assert.deepEqual((await state(page)).marks, []);
  await action(page, "Jump to sentence").first().click();
  assert.deepEqual((await state(page)).seeks, [9]);
  assert.equal(await page.locator(".article-text:focus").count(), 1);
  assert.equal(await page.locator(".article-summary[open]").count(), 0);
});

test("cancels superseded requests, retries invalid replies and clears removed panels", async (t) => {
  const page = await setup(t);
  await toggle(page).click();
  await page.waitForFunction(() => window.probe.workers.length === 1);
  await toggle(page).click();
  await page.waitForFunction(() => window.probe.workers[0].terminated);
  await toggle(page).click();
  await reply(page, 0, [0, 8]);
  await reply(page, 1, [1, 300]);
  await action(page, "Retry").click();
  await reply(page, 2, []);
  assert.match(
    await page.locator(".article-summary").innerText(),
    /no key sentences/i,
  );
  assert.equal(await quote(page).count(), 0);
  await page.evaluate(() => window.probe.stop());
  assert.equal(await page.locator(".article-summary").count(), 0);
});

test("scopes explicit save actions, protects pending edits and preserves editor focus without CSS highlights", async (t) => {
  const page = await setup(t, { save: true, fallback: true });
  await toggle(page).click();
  await reply(page, 0, [9, 14]);
  assert.equal(await action(page, "Show in article").count(), 0);
  const highlight = action(page, "Highlight");
  assert.equal(
    await highlight.getAttribute("aria-describedby"),
    await quote(page).getAttribute("id"),
  );
  await highlight.click();
  await highlight.evaluate((el) => el.click());
  assert.deepEqual((await state(page)).saves, [
    { passage: { start: 9, end: 14, quote: second }, action: "highlight" },
  ]);
  await page.evaluate(() => window.probe.failed(new Error("private error")));
  assert.doesNotMatch(
    await page.locator(".article-summary").innerText(),
    /private error/,
  );
  await action(page, "Add note").click();
  await page.evaluate(() => window.probe.saved("Note editor opened."));
  assert.equal(await page.locator("#editor:focus").count(), 1);
  await page.evaluate(() => {
    window.probe.active = false;
  });
  await highlight.evaluate((el) => el.click());
  assert.equal((await state(page)).saves.length, 2);
});

test("keeps the article stable at large type in a narrow RTL reader and omits the disclosure from print", async (t) => {
  const page = await setup(t, { save: true });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => {
    document.documentElement.dir = "rtl";
    document.documentElement.style.fontSize = "200%";
  });
  const box = () => page.locator(".article-text").boundingBox();
  const original = await box();
  await toggle(page).click();
  await reply(page, 0, [9, 14, 0, 8]);
  assert.deepEqual(await box(), original);
  const measures = await page.locator(".article-summary").evaluate((panel) => ({
    fits: document.documentElement.scrollWidth <= innerWidth,
    touch: [...panel.querySelectorAll("button, summary")].every(
      (el) => el.getBoundingClientRect().height >= 44,
    ),
    overview: Number.parseFloat(
      getComputedStyle(panel.querySelector("blockquote")).fontSize,
    ),
    supporting: Number.parseFloat(
      getComputedStyle(panel.querySelector("li + li blockquote")).fontSize,
    ),
  }));
  assert.ok(measures.fits && measures.touch);
  assert.ok(measures.overview > measures.supporting);
  await page.emulateMedia({ media: "print" });
  assert.equal(await page.locator(".article-summary").isVisible(), false);
});

test("drops detached article replies before they can populate the reader", async (t) => {
  const page = await setup(t);
  await toggle(page).click();
  await page.waitForFunction(() => window.probe.workers.length === 1);
  await page.locator(".article-text").evaluate((body) => body.remove());
  await reply(page, 0, [9, 14]);
  assert.equal(await quote(page).count(), 0);
  assert.equal(await page.locator(".article-summary").count(), 0);
});

test("reveals the requested sentence inside the full-screen reader", async (t) => {
  const page = await setup(t);
  await page.evaluate(() => {
    const reader = document.querySelector(".folio-reader");
    const body = reader.querySelector(".article-text");
    body.style.marginTop = "120vh";
    reader.addEventListener(
      "click",
      () => {
        void reader.requestFullscreen();
      },
      { once: true },
    );
  });
  await toggle(page).click();
  await reply(page, 0, [9, 14]);
  await page.waitForFunction(() => document.fullscreenElement !== null);
  await action(page, "Jump to sentence").click();
  const visible = await page.locator(".article-text").evaluate((body) => {
    const range = document.createRange();
    range.setStart(body.firstChild, 10);
    range.setEnd(body.firstChild, 15);
    const rect = range.getBoundingClientRect();
    const frame = document.fullscreenElement.getBoundingClientRect();
    return (
      rect.top >= frame.top &&
      rect.bottom <= frame.bottom &&
      body === document.activeElement
    );
  });
  assert.ok(visible);
  assert.deepEqual((await state(page)).seeks, [9]);
});
