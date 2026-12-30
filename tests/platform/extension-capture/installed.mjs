// Exercise the actual Chromium extension origin using a disposable browser profile.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchExtension, extensionWorker } from "./extension-browser.mjs";
import { browserTimeout, withinBrowserTimeout } from "./browser-timeout.mjs";
import { readStoredCaptures } from "./stored-state.mjs";

const profile = await mkdtemp(join(tmpdir(), "openpaper-installed-extension-"));
const source = "https://example.org/openpaper-installed-capture";
const launch = () => launchExtension(profile);

function assertPermissions(grants) {
  assert.deepEqual(grants.permissions.sort(), ["activeTab", "scripting"]);
  assert.deepEqual(grants.origins ?? [], []);
}

async function openPopup(context) {
  const worker = await extensionWorker(context);
  const runtime = await withinBrowserTimeout(
    worker.evaluate(async () => ({
      id: chrome.runtime.id,
      name: chrome.runtime.getManifest().name,
      popup: chrome.runtime.getManifest().action.default_popup,
      startupListener: chrome.runtime.onStartup.hasListeners(),
      grants: await chrome.permissions.getAll(),
    })),
    "extension service worker",
  );
  assert.equal(runtime.name, "Openpaper capture");
  assert.equal(runtime.popup, "popup.html");
  assert.equal(runtime.startupListener, true);
  assert.equal(worker.url(), `chrome-extension://${runtime.id}/background.js`);
  assertPermissions(runtime.grants);

  const popup = await withinBrowserTimeout(context.newPage(), "popup page");
  await popup.goto(`chrome-extension://${runtime.id}/${runtime.popup}`);
  assert.equal(await popup.title(), runtime.name);
  assert.equal(await popup.evaluate(() => chrome.runtime.id), runtime.id);
  await popup.waitForFunction(
    () => document.querySelector("form button")?.disabled === false,
    undefined,
    { timeout: browserTimeout },
  );
  assert.match(
    await popup.locator("output").textContent(),
    /^Ready to save\.$/,
  );
  assert.equal(await popup.getByRole("button", { name: "Retry" }).count(), 0);
  await popup.getByText("Saved receipts", { exact: true }).click();
  assert.match(
    await popup.locator("#library-id").textContent(),
    /^Browser library ID: library:/,
  );
  return { popup, id: runtime.id };
}

let context;
try {
  context = await launch();
  const first = await openPopup(context);
  const history = first.popup.locator("#receipts li");
  assert.equal(await history.count(), 0);
  await first.popup.getByText("Other save options", { exact: true }).click();
  await first.popup.getByLabel("Page URL").fill(source);
  await first.popup.getByRole("button", { name: "Save URL" }).click();
  await first.popup.waitForFunction(
    () =>
      document
        .querySelector("output")
        .textContent.startsWith("Saved in extension library."),
    undefined,
    { timeout: browserTimeout },
  );
  const saved = await withinBrowserTimeout(
    first.popup.evaluate(readStoredCaptures),
    "stored capture",
  );
  assert.equal(saved.outbox.length, 1);
  assert.equal(saved.published.length, 1);
  const [{ capture, receipt, receiptBytes }] = saved.outbox;
  const [
    { key, manifest, receipt: publishedReceipt, receiptBytes: publishedBytes },
  ] = saved.published;
  assert.deepEqual(publishedBytes, receiptBytes);
  assert.deepEqual(publishedReceipt, receipt);
  assert.deepEqual(key, ["library", saved.library, "capture/" + capture]);
  assert.equal(receipt.capture, capture);
  assert.deepEqual(receipt.destination, { Local: saved.library });
  assert.equal(manifest.capture, capture);
  assert.deepEqual(manifest.destination, receipt.destination);
  assert.equal(manifest.observed_url, source);
  assert.equal(manifest.kind, "UrlRequest");
  const entry = `${receipt.item} · ${saved.library}`;
  assert.deepEqual(await history.allTextContents(), [entry]);
  assertPermissions(
    await first.popup.evaluate(() => chrome.permissions.getAll()),
  );

  await context.close();
  context = await launch();
  const reopened = await openPopup(context);
  assert.equal(reopened.id, first.id);
  assert.deepEqual(
    await reopened.popup.locator("#receipts li").allTextContents(),
    [entry],
  );
  assert.deepEqual(
    await withinBrowserTimeout(
      reopened.popup.evaluate(readStoredCaptures),
      "stored capture after restart",
    ),
    saved,
  );
  console.log(
    "Chromium",
    context.browser().version(),
    "installed extension: service worker, popup URL capture, one persisted receipt after restart, no host grants",
  );
} finally {
  try {
    await context?.close();
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}
