// Exercise Chromium's default toolbar action and its temporary active-tab access.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";
import { chromium } from "../../../browser/glue/node_modules/playwright/index.mjs";
import { openToolbarPopup } from "./toolbar-popup.mjs";
import { browserTimeout, withinBrowserTimeout } from "./browser-timeout.mjs";
import { readStoredCaptures } from "./stored-state.mjs";

const extension = fileURLToPath(
  new URL("../../../target/extension/chrome/", import.meta.url),
);
const profile = await mkdtemp(join(tmpdir(), "openpaper-toolbar-extension-"));
const text = "Synthetic toolbar article 😀";
const fixture = `<article><p>${text}</p><p hidden>Synthetic hidden text</p></article>`;
const server = createServer((req, res) => {
  if (!req.url.startsWith("/article")) return res.writeHead(404).end();
  res.setHeader("Content-Type", "text/html;charset=utf-8");
  res.end(fixture);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/article`;
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    timeout: browserTimeout,
    channel: "chromium",
    headless: true,
    executablePath: process.env.OPENPAPER_CHROMIUM,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--disable-dev-shm-usage",
    ],
  });
  context.setDefaultTimeout(browserTimeout);
  context.setDefaultNavigationTimeout(browserTimeout);
  await context.route(/^https?:\/\//, (route) =>
    new URL(route.request().url()).origin === new URL(url).origin
      ? route.continue()
      : route.abort(),
  );
  const isExtension = (worker) =>
    worker.url().startsWith("chrome-extension://");
  const worker =
    context.serviceWorkers().find(isExtension) ??
    (await context.waitForEvent("serviceworker", {
      predicate: isExtension,
      timeout: browserTimeout,
    }));
  const extensionId = await withinBrowserTimeout(
    worker.evaluate(() => chrome.runtime.id),
    "extension service worker",
  );
  const page = await withinBrowserTimeout(context.newPage(), "article page");
  await page.goto(url + "?synthetic=omitted");
  await page.bringToFront();
  const before = await withinBrowserTimeout(
    worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      return { url: tab.url, grants: await chrome.permissions.getAll() };
    }),
    "permissions before default action",
  );
  assert.equal(before.url, undefined);
  assert.deepEqual(before.grants.permissions.sort(), [
    "activeTab",
    "scripting",
  ]);
  assert.deepEqual(before.grants.origins ?? [], []);

  const popup = await openToolbarPopup(context, page, extensionId);
  try {
    await popup.waitFor(
      () => document.querySelector("#page")?.disabled === false,
    );
    assert.equal(await popup.evaluate(() => chrome.runtime.id), extensionId);
    assert.equal(
      await popup.evaluate(
        () => document.querySelector("#receipts").childElementCount,
      ),
      0,
    );
    await popup.click("#page");
    await popup.waitFor(() =>
      document
        .querySelector("output")
        .textContent.startsWith("Saved in extension library "),
    );
    const saved = await popup.evaluate(readStoredCaptures);
    assert.equal(saved.outbox.length, 1);
    assert.equal(saved.published.length, 1);
    const [{ capture, receipt, receiptBytes }] = saved.outbox;
    const [
      {
        key,
        manifest,
        text: storedText,
        receipt: publishedReceipt,
        receiptBytes: publishedBytes,
      },
    ] = saved.published;
    assert.deepEqual(publishedBytes, receiptBytes);
    assert.deepEqual(publishedReceipt, receipt);
    assert.deepEqual(key, ["library", saved.library, "capture/" + capture]);
    assert.equal(receipt.capture, capture);
    assert.deepEqual(receipt.destination, { Local: saved.library });
    assert.equal(manifest.kind, "BrowserSnapshot");
    assert.equal(manifest.observed_url, url);
    assert.equal(manifest.capture, receipt.capture);
    assert.deepEqual(manifest.destination, receipt.destination);
    assert.equal(storedText, text);
    const ui = await popup.evaluate(async () => {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      return {
        activeUrl: tab.url,
        history: Array.from(
          document.querySelectorAll("#receipts li"),
          (entry) => entry.textContent,
        ),
        grants: await chrome.permissions.getAll(),
      };
    });
    assert.equal(ui.activeUrl, url + "?synthetic=omitted");
    assert.deepEqual(ui.history, [
      `${receipt.item} · ${receipt.destination.Local}`,
    ]);
    assert.deepEqual(ui.grants.permissions.sort(), before.grants.permissions);
    assert.deepEqual(ui.grants.origins ?? [], []);
  } finally {
    await popup.detach();
  }
  console.log(
    "Chromium",
    context.browser().version(),
    "default action: active-tab visible article capture, no host grants",
  );
} finally {
  try {
    await context?.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(profile, { recursive: true, force: true });
  }
}
