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
    if (["/dm-sans.woff2", "/newsreader.woff2"].includes(url.pathname))
      return route.fulfill({
        contentType: "font/woff2",
        body: await readFile(new URL(url.pathname.slice(1), glue)),
      });
    if (url.pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><main id="offline-articles"><div class="folio-reader"><div class="article-text" tabindex="0"></div><details class="article-find"></details><details class="article-pace"></details><button id="editor">Editor</button></div></main>',
      });
    if (
      !/^\/(?:article-summary(?:-[a-z-]+)?|article-search-client|reading-geometry|paced-reading(?:-close)?)$/.test(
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
    "library-layout",
    "fonts",
    "articles",
    "folio-icons",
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

async function startPace(page) {
  await page.evaluate(async () => {
    const { pacedReading } = await import("/paced-reading");
    const pace = pacedReading();
    document.querySelector(".article-pace").replaceWith(pace.panel);
    pace.panel.name = "article-reading-mode";
    window.probe.reads = 0;
    window.probe.freed = 0;
    pace.bind({
      current: () => {
        window.probe.reads++;
        return 0;
      },
      seek: (offset) => window.probe.seeks.push(offset),
      open: () => {
        let index = 0;
        return {
          index: () => index,
          count: () => 1000,
          word: () => String(index),
          start: () => index,
          seek: (i) => {
            index = i;
          },
          advance: () => {
            index++;
            return true;
          },
          free: () => {
            window.probe.freed++;
          },
        };
      },
    });
  });
  await page.clock.install();
  await page.locator(".article-pace > summary").click();
  await action(page, "Play").click();
  await page.clock.runFor(250);
  assert.equal(await page.locator(".article-pace-word").textContent(), "1");
  return page.evaluate(() => window.probe.reads);
}

test("opening Summary releases active paced playback without seeking or checkpointing", async (t) => {
  const page = await setup(t);
  const before = await startPace(page);
  await toggle(page).click();
  await page.clock.runFor(300);
  const result = await page.evaluate(() => ({
    reads: window.probe.reads,
    seeks: window.probe.seeks,
    freed: window.probe.freed,
    open: [...document.querySelectorAll("details[open]")].map(
      (el) => el.className,
    ),
  }));
  assert.deepEqual(result, {
    reads: before,
    seeks: [],
    freed: 1,
    open: ["article-summary"],
  });
});

for (const directClose of [false, true]) {
  test(
    "coalesced disclosure mutations preserve the cause of the pace close, direct=" +
      directClose,
    async (t) => {
      const page = await setup(t);
      const before = await startPace(page);
      await page.evaluate((directClose) => {
        const pace = document.querySelector(".article-pace");
        const summary = document.querySelector(".article-summary");
        if (directClose) pace.open = false;
        summary.open = true;
        summary.open = false;
      }, directClose);
      await page.clock.runFor(300);
      const result = await page.evaluate(() => ({
        seeks: window.probe.seeks,
        reads: window.probe.reads,
        frees: window.probe.freed,
        open: document.querySelectorAll("details[open]").length,
      }));
      assert.deepEqual(result, {
        seeks: directClose ? [1] : [],
        reads: directClose ? before + 1 : before,
        frees: 1,
        open: 0,
      });
    },
  );
}

for (const outcome of ["saved", "failed"]) {
  test(
    "reopened Summary suppresses old " +
      outcome +
      " feedback while protecting an in-flight save",
    async (t) => {
      const page = await setup(t, { save: true });
      await toggle(page).click();
      await reply(page, 0, [9, 14]);
      await action(page, "Show in article").click();
      const highlight = action(page, "Highlight");
      await highlight.click();
      await toggle(page).click();
      await toggle(page).click();
      await highlight.evaluate((el) => el.click());
      await page.evaluate((outcome) => {
        if (outcome === "saved") window.probe.saved("Old save");
        else window.probe.failed(Error("Old failure"));
      }, outcome);
      const message = page.getByRole("status", { name: "Summary status" });
      assert.equal(await message.textContent(), "");
      assert.equal((await state(page)).saves.length, 1);
      assert.deepEqual((await state(page)).marks, ["openpaper-summary"]);
      await highlight.click();
      await page.evaluate(() => window.probe.saved("Current save"));
      assert.equal(await message.textContent(), "Current save");
    },
  );
}

test("Retry preserves keyboard focus so Escape cancels the new request", async (t) => {
  const page = await setup(t);
  await toggle(page).click();
  await reply(page, 0, [0, 999]);
  await action(page, "Retry").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.probe.workers.length === 2);
  assert.ok(await toggle(page).evaluate((el) => el === document.activeElement));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.probe.workers[1].terminated);
  assert.equal(await page.locator(".article-summary[open]").count(), 0);
  assert.ok(await toggle(page).evaluate((el) => el === document.activeElement));
});

test("row actions fit their full labels at phone and narrow desktop widths", async (t) => {
  const page = await setup(t, { save: true });
  await toggle(page).click();
  await reply(page, 0, [9, 14]);
  for (const width of [320, 800]) {
    await page.setViewportSize({ width, height: 640 });
    for (const size of ["100%", "200%"]) {
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = size;
      }, size);
      await page.evaluate(() => document.fonts.ready);
      const buttons = await page
        .locator(".article-summary li button")
        .evaluateAll((els) =>
          els.map((el) => {
            const range = document.createRange();
            const text = el.firstChild;
            const bounds = el.getBoundingClientRect();
            const intactWords = [...el.textContent.matchAll(/\S+/g)].every(
              (word) => {
                range.setStart(text, word.index);
                range.setEnd(text, word.index + word[0].length);
                const rects = [...range.getClientRects()];
                return (
                  rects.length === 1 &&
                  rects[0].left >= bounds.left &&
                  rects[0].right <= bounds.right
                );
              },
            );
            range.selectNodeContents(el);
            const lines = range.getClientRects().length;
            return {
              label: el.textContent,
              display: getComputedStyle(el).display,
              width: bounds.width,
              intactWords,
              lines,
              visible: bounds.right <= innerWidth && bounds.left >= 0,
            };
          }),
        );
      t.diagnostic(
        JSON.stringify({
          width,
          size,
          buttons: buttons.map(({ label, width, lines }) => ({
            label,
            width,
            lines,
          })),
        }),
      );
      for (const button of buttons) {
        assert.equal(
          button.display,
          "flex",
          JSON.stringify({ width, size, button }),
        );
        assert.ok(
          button.intactWords &&
            button.visible &&
            button.width >= 44 &&
            button.lines <= (width === 320 && size === "200%" ? 2 : 1),
          JSON.stringify({ width, size, button }),
        );
      }
    }
  }
});
