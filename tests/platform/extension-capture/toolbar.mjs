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
    channel: "chromium",
    headless: true,
    executablePath: process.env.OPENPAPER_CHROMIUM,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--disable-dev-shm-usage",
    ],
  });
  await context.route(/^https?:\/\//, (route) =>
    new URL(route.request().url()).origin === new URL(url).origin
      ? route.continue()
      : route.abort(),
  );
  const isExtension = (worker) =>
    worker.url().startsWith("chrome-extension://");
  const worker =
    context.serviceWorkers().find(isExtension) ??
    (await context.waitForEvent("serviceworker", { predicate: isExtension }));
  const extensionId = await worker.evaluate(() => chrome.runtime.id);
  const page = await context.newPage();
  await page.goto(url + "?synthetic=omitted");
  await page.bringToFront();
  const before = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    return { url: tab.url, grants: await chrome.permissions.getAll() };
  });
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
    const saved = await popup.evaluate(async () => {
      const { openLibrary, replay } = await import("./client.js");
      const { readRow } = await import("./storage.js");
      const { db, library } = await openLibrary();
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      const decode = (bytes) =>
        JSON.parse(new TextDecoder().decode(bytes)).payload;
      try {
        const receipts = await replay(db);
        const receipt = decode(receipts[0]).Receipt;
        const scope = ["library", library];
        const intake = await readRow(db, scope, "capture/" + receipt.capture);
        const manifest = decode(intake.begin).Capture.Begin;
        const blob = await readRow(db, scope, "blob/" + manifest.payload.blob);
        return {
          receiptCount: receipts.length,
          activeUrl: tab.url,
          receipt,
          manifest,
          text: await blob.text(),
          history: Array.from(
            document.querySelectorAll("#receipts li"),
            (entry) => entry.textContent,
          ),
          grants: await chrome.permissions.getAll(),
        };
      } finally {
        db.close();
      }
    });
    assert.equal(saved.receiptCount, 1);
    assert.equal(saved.activeUrl, url + "?synthetic=omitted");
    assert.equal(saved.manifest.kind, "BrowserSnapshot");
    assert.equal(saved.manifest.observed_url, url);
    assert.equal(saved.manifest.capture, saved.receipt.capture);
    assert.deepEqual(saved.manifest.destination, saved.receipt.destination);
    assert.equal(saved.text, text);
    assert.deepEqual(saved.history, [
      `${saved.receipt.item} · ${saved.receipt.destination.Local}`,
    ]);
    assert.deepEqual(
      saved.grants.permissions.sort(),
      before.grants.permissions,
    );
    assert.deepEqual(saved.grants.origins ?? [], []);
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
