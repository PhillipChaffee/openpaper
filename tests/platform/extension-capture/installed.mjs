// Exercise the actual Chromium extension origin using a disposable browser profile.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";
import { chromium } from "../../../browser/glue/node_modules/playwright/index.mjs";

const extension = fileURLToPath(
  new URL("../../../target/extension/chrome/", import.meta.url),
);
const profile = await mkdtemp(join(tmpdir(), "openpaper-installed-extension-"));
const source = "https://example.org/openpaper-installed-capture";
const launch = () =>
  chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    offline: true,
    executablePath: process.env.OPENPAPER_CHROMIUM,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--disable-dev-shm-usage",
    ],
  });

function assertPermissions(grants) {
  assert.deepEqual(grants.permissions.sort(), ["activeTab", "scripting"]);
  assert.deepEqual(grants.origins ?? [], []);
}

async function openPopup(context) {
  const isExtension = (worker) =>
    worker.url().startsWith("chrome-extension://");
  const worker =
    context.serviceWorkers().find(isExtension) ??
    (await context.waitForEvent("serviceworker", { predicate: isExtension }));
  const runtime = await worker.evaluate(async () => ({
    id: chrome.runtime.id,
    name: chrome.runtime.getManifest().name,
    popup: chrome.runtime.getManifest().action.default_popup,
    startupListener: chrome.runtime.onStartup.hasListeners(),
    grants: await chrome.permissions.getAll(),
  }));
  assert.equal(runtime.name, "Openpaper capture");
  assert.equal(runtime.popup, "popup.html");
  assert.equal(runtime.startupListener, true);
  assert.equal(worker.url(), `chrome-extension://${runtime.id}/background.js`);
  assertPermissions(runtime.grants);

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${runtime.id}/${runtime.popup}`);
  assert.equal(await popup.title(), runtime.name);
  assert.equal(await popup.evaluate(() => chrome.runtime.id), runtime.id);
  await popup.waitForFunction(
    () => !document.querySelector("form button").disabled,
  );
  assert.match(
    await popup.locator("output").textContent(),
    /^Destination library:/,
  );
  assert.equal(await popup.getByRole("button", { name: "Retry" }).count(), 0);
  await popup.getByText("Saved receipts", { exact: true }).click();
  return { popup, id: runtime.id };
}

// Read the durable outbox and library records without asking the capture code to replay them.
async function readState(popup) {
  return popup.evaluate(async () => {
    const { openStore, readRow } = await import("./storage.js");
    const db = await openStore("openpaper-extension", () => {});
    const decode = (bytes) =>
      JSON.parse(new TextDecoder().decode(bytes)).payload;
    try {
      const keys = await new Promise((resolve, reject) => {
        const tx = db.transaction("rows");
        const read = tx.objectStore("rows").getAllKeys();
        tx.oncomplete = () => resolve(read.result);
        tx.onabort = () => reject(tx.error);
      });
      const outbox = await Promise.all(
        keys
          .filter(
            (key) => key[0] === "extension-outbox" && key[2] === "pending",
          )
          .map(async (key) => {
            const bytes = await readRow(db, key.slice(0, 2), key[2]);
            if (!(bytes instanceof Uint8Array))
              throw new Error("Unconfirmed capture");
            return { capture: key[1], receipt: decode(bytes).Receipt };
          }),
      );
      const published = await Promise.all(
        keys
          .filter(
            (key) => key[0] === "library" && key[2]?.startsWith("capture/"),
          )
          .map(async (key) => {
            const intake = await readRow(db, key.slice(0, 2), key[2]);
            return {
              key,
              manifest: decode(intake.begin).Capture.Begin,
              receipt: decode(intake.receipt).Receipt,
            };
          }),
      );
      return {
        library: await readRow(db, ["extension-configuration"], "library"),
        outbox,
        published,
      };
    } finally {
      db.close();
    }
  });
}

let context;
try {
  context = await launch();
  const first = await openPopup(context);
  const history = first.popup.locator("#receipts li");
  assert.equal(await history.count(), 0);
  await first.popup.getByLabel("Page URL").fill(source);
  await first.popup.getByRole("button", { name: "Save URL" }).click();
  await first.popup.waitForFunction(() =>
    document
      .querySelector("output")
      .textContent.startsWith("Saved in extension library "),
  );
  const saved = await readState(first.popup);
  assert.equal(saved.outbox.length, 1);
  assert.equal(saved.published.length, 1);
  const [{ capture, receipt }] = saved.outbox;
  const [{ key, manifest, receipt: publishedReceipt }] = saved.published;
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
  assert.deepEqual(await readState(reopened.popup), saved);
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
