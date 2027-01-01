import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import process from "node:process";
import { test } from "node:test";
import { chromium } from "../../../browser/glue/node_modules/playwright/index.mjs";

const packaged = new URL("../../../target/offline-reader/", import.meta.url);
const contentTypes = {
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  wasm: "application/wasm",
  png: "image/png",
  woff2: "font/woff2",
  txt: "text/plain",
  webmanifest: "application/manifest+json",
};

test(
  "packaged article summaries work offline in a dedicated Chromium worker",
  { timeout: 60000 },
  async (t) => {
    const inventory = JSON.parse(
      await readFile(new URL("reader-assets.json", packaged), "utf8"),
    );
    const assets = new Map();
    for (const { path } of inventory) {
      assets.set("/" + path, {
        type: contentTypes[path.split(".").at(-1)],
        body: await readFile(new URL(path, packaged)),
      });
    }
    assets.set("/", assets.get("/index.html"));
    assets.set("/probe", {
      type: "text/html",
      body: "<!doctype html><title>Summary worker smoke</title>",
    });
    assert.ok(assets.has("/article-summary-worker.js"));
    const requests = [];
    const server = createServer((request, response) => {
      requests.push(request.url);
      const asset = assets.get(request.url);
      if (!asset) {
        response.writeHead(404).end();
        return;
      }
      response
        .writeHead(200, {
          "Content-Type": asset.type,
          "Cache-Control": "no-store",
        })
        .end(asset.body);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    let browser;
    try {
      assert.ok(
        process.env.OPENPAPER_CHROMIUM,
        "Set OPENPAPER_CHROMIUM to an installed test browser",
      );
      browser = await chromium.launch({
        executablePath: process.env.OPENPAPER_CHROMIUM,
        args: [
          "--disable-background-networking",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ],
      });
      const origin = "http://127.0.0.1:" + server.address().port;
      const context = await browser.newContext();
      await context.route("**/*", (route) =>
        route
          .request()
          .url()
          .startsWith(origin + "/")
          ? route.continue()
          : route.abort(),
      );
      const page = await context.newPage();
      await page.goto(origin + "/probe");
      await page.evaluate(async () => {
        await navigator.serviceWorker.register("/sw.js", { type: "module" });
        await navigator.serviceWorker.ready;
      });
      await page.reload();
      await page.waitForFunction(
        () => navigator.serviceWorker.controller !== null,
      );
      assert.ok(
        await page.evaluate(async () =>
          Boolean(await caches.match("/article-summary-worker.js")),
        ),
      );
      assert.ok(
        await page.evaluate(async () =>
          Boolean(await caches.match("/openpaper_browser_bg.wasm")),
        ),
      );

      await context.setOffline(true);
      assert.equal(await page.evaluate(() => navigator.onLine), false);
      const requestCount = requests.length;
      const outcome = await page.evaluate(async () => {
        const summarize = async (text) => {
          const worker = new Worker("/article-summary-worker.js", {
            type: "module",
          });
          try {
            let completed = false;
            const reply = new Promise((resolve, reject) => {
              worker.onmessage = ({ data }) => {
                completed = true;
                resolve(data);
              };
              worker.onerror = worker.onmessageerror = () =>
                reject(Error("Worker unavailable"));
            });
            worker.postMessage(text);
            const timer = new Promise((resolve) =>
              setTimeout(() => resolve(!completed), 0),
            );
            const [data, timerBeforeReply] = await Promise.all([reply, timer]);
            return {
              ok: data.ok,
              typed: data.result instanceof Uint32Array,
              ranges: data.result && Array.from(data.result),
              timerBeforeReply,
            };
          } finally {
            worker.terminate();
          }
        };
        const ranked = await summarize(
          "今天晴朗。海鸟依靠海岸湿地。海鸟迁徙。海岸湿地扩大。",
        );
        const ineligible = await summarize("Reader Notes");
        const punctuation = await summarize("!?".repeat(131072));
        const repeated = await summarize("Owls hunt.      ".repeat(16384));
        return { ranked, ineligible, punctuation, repeated };
      });
      assert.equal(outcome.ranked.ok, true);
      assert.equal(outcome.ranked.typed, true);
      assert.deepEqual(outcome.ranked.ranges.slice(0, 2), [5, 14]);
      for (const item of [outcome.ineligible, outcome.punctuation]) {
        assert.equal(item.ok, true);
        assert.equal(item.typed, true);
        assert.deepEqual(item.ranges, []);
      }
      assert.equal(outcome.repeated.ok, true);
      assert.equal(outcome.repeated.typed, true);
      assert.deepEqual(outcome.repeated.ranges, [0, 10]);
      assert.equal(requests.length, requestCount);
      t.diagnostic(
        "Offline cache supplied worker and Wasm, with zero loopback requests during four summaries. " +
          `Main-thread timer before reply (punctuation, repeated sentences): ${outcome.punctuation.timerBeforeReply}, ${outcome.repeated.timerBeforeReply}.`,
      );
    } finally {
      await browser?.close();
      server.close();
      server.closeAllConnections();
    }
  },
);
