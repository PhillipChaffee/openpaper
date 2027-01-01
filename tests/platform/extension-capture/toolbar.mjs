// Exercise Chromium's default toolbar action and its temporary active-tab access.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchExtension, extensionWorker } from "./extension-browser.mjs";
import { openToolbarPopup } from "./toolbar-popup.mjs";
import { verifyToolbarLayout } from "./toolbar-layout.mjs";
import { verifyToolbarMeasurement } from "./toolbar-layout-fixture.mjs";
import { withinBrowserTimeout } from "./browser-timeout.mjs";
import { readStoredCaptures } from "./stored-state.mjs";
import { selectedArticle, verifySavedPage } from "./saved-page.mjs";

const profile = await mkdtemp(join(tmpdir(), "openpaper-toolbar-extension-"));
const text = "Synthetic toolbar article 😀";
const fixture = `<article><p>${text}</p><p hidden>Synthetic hidden text</p></article>`;
const server = createServer((req, res) => {
  if (!req.url.startsWith("/article")) return res.writeHead(404).end();
  res.setHeader("Content-Type", "text/html;charset=utf-8");
  res.end(
    req.url.split("?")[0] === "/article/selected" ? selectedArticle : fixture,
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/article`;
let context;
try {
  context = await launchExtension(profile, [new URL(url).origin]);
  const worker = await extensionWorker(context);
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
    const { bodyWidth: width } = await verifyToolbarLayout(popup);
    assert.ok(width >= 320 && width <= 400, `Toolbar popup width: ${width}px`);
    assert.equal(await popup.evaluate(() => chrome.runtime.id), extensionId);
    assert.equal(
      await popup.evaluate(
        () => document.querySelector("#receipts").childElementCount,
      ),
      0,
    );
    await verifyVisible(popup, "#page");
    assert.deepEqual(await popup.accessibleControl("#page"), {
      role: "button",
      name: "Save visible page text",
    });
    await popup.click("#page");
    await popup.waitFor(() =>
      document
        .querySelector("output")
        .textContent.startsWith("Saved in extension library."),
    );
    await verifyVisible(popup, "output");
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
    await popup.click("#receipt-details summary");
    const ui = await popup.evaluate(async () => {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      return {
        activeUrl: tab.url,
        rowCount: document.querySelectorAll("#receipts li").length,
        history: Array.from(
          document.querySelectorAll("#receipts li .receipt-id"),
          (entry) => entry.textContent,
        ),
        libraryId: document.querySelector("#library-id").textContent,
        grants: await chrome.permissions.getAll(),
      };
    });
    assert.equal(ui.activeUrl, url + "?synthetic=omitted");
    assert.equal(ui.libraryId, "Browser library ID: " + saved.library);
    assert.equal(ui.rowCount, 1);
    assert.deepEqual(
      ui.history,
      [`${receipt.item} · ${receipt.destination.Local}`],
      "The saved receipt must display its exact item and library IDs in .receipt-id",
    );
    assert.deepEqual(ui.grants.permissions.sort(), before.grants.permissions);
    assert.deepEqual(ui.grants.origins ?? [], []);
  } finally {
    await popup.detach();
  }
  await verifyToolbarMeasurement(context);
  await verifySavedPage(context, page, extensionId, url);
  console.log(
    "Chromium",
    context.browser().version(),
    "default action: active-tab visible article capture, saved passage reopened offline, no host grants",
  );
} finally {
  try {
    await context?.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(profile, { recursive: true, force: true });
  }
}

async function verifyVisible(popup, selector) {
  assert.equal(
    await popup.evaluate((selector) => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return (
        scrollY === 0 &&
        rect.top >= 0 &&
        rect.height > 0 &&
        rect.bottom <= Math.min(innerHeight, 498)
      );
    }, selector),
    true,
    `${selector} must fit the initial toolbar viewport`,
  );
}
