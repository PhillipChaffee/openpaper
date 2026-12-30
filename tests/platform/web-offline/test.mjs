import { relative, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { checkAfterShellUpdate, checkArticleDownload, saveBeforeShellUpdate } from "./article-download.mjs";
import { checkOfflineFonts } from "./installability.mjs";
import { checkAppearance, checkContrast, checkLibraryShell, checkStandaloneShell } from "./appearance.mjs";
import { checkSearchResponsiveness } from "./search-responsiveness.mjs";
import { upgradeState, waitForRetiredShell, waitForWaitingShell, watchUpgrade, workerProbeSource } from "./worker-upgrade.mjs";

// Only the reader's decorative bookmark belongs in the production shell.
async function checkReaderMark(page, expect) {
  const mark = page.locator(".masthead svg");
  await expect(page.locator("img")).toHaveCount(0);
  await expect(mark).toHaveAttribute("aria-hidden", "true");
  await expect(page.locator(".masthead p")).toHaveText("Openpaper");
  await expect(mark).toBeVisible();
  const markSize = await mark.boundingBox();
  assert.ok(markSize.width >= 12 && markSize.height >= 16);
}

export async function run(engine, expect) {
  const root = new URL("../../../", import.meta.url);
  const source = (path) => readFile(new URL(path, root), "utf8");
  const shell = "<!doctype html><title>Store fixtures</title>";
  const proofWorker = await source("target/offline-reader-proof/sw.js");
  const readerWorker = await source("target/offline-reader/sw.js");
  const originalVersion = /"version":"([a-f0-9]{64})"/u.exec(proofWorker)[1];
  const version = /"version":"([a-f0-9]{64})"/u.exec(readerWorker)[1];
  let upgraded = false;
  const assets = new Map([
    ["/", ["text/html", shell]],
    [
      "/scenario.js",
      [
        "text/javascript",
        await source("tests/platform/web-offline/scenario.js"),
      ],
    ],
    [
      "/frames",
      ["application/json", await source("tests/fixtures/wire/valid.ndjson")],
    ],
  ]);
  const types = {
    html: "text/html",
    css: "text/css",
    js: "text/javascript",
    wasm: "application/wasm",
    woff2: "font/woff2",
    png: "image/png",
    webmanifest: "application/manifest+json",
    json: "application/json",
    txt: "text/plain",
  };
  const packageAssets = async (name) => {
    const packaged = new URL("target/" + name + "/", root);
    const map = new Map();
    for (const entry of await readdir(packaged, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = relative(fileURLToPath(packaged), join(entry.parentPath, entry.name));
      map.set("/" + path, [types[path.split(".").at(-1)], await readFile(new URL(path, packaged))]);
    }
    map.set("/", map.get("/index.html"));
    return map;
  };
  const proofAssets = await packageAssets("offline-reader-proof");
  const readerAssets = await packageAssets("offline-reader");
  assert.notEqual(originalVersion, version);
  assert.ok(proofAssets.has("/reader.js"));
  assert.ok(proofAssets.has("/assets/glaze-0.png"));
  assert.ok(!proofAssets.has("/appearance.js"));
  assert.ok(readerAssets.has("/appearance.js"));
  for (const path of ["/dm-sans.woff2", "/newsreader.woff2"]) {
    assert.ok(readerAssets.has(path), path);
    assert.ok(!proofAssets.has(path), path);
  }
  for (const path of readerAssets.keys()) {
    assert.ok(!/\/(assets\/|reader\.js$|openpaper_ui|captured-reader\.js$)/u.test(path), path);
  }
  for (const [path, asset] of readerAssets) {
    if (path.endsWith(".js") || path.endsWith(".wasm")) assets.set(path, asset);
  }
  const workerRequests = [];
  let articleService;
  let articleServiceError;
  const setArticleService = (service) => { articleService = service; };
  const server = createServer((req, res) => {
    if (articleService && ["/v1/login", "/v1/session", "/v1/logout", "/v2/changes"].includes(req.url)) {
      articleService(req, res).catch((error) => {
        articleServiceError ??= error;
        res.destroy();
      });
      return;
    }
    const reader = req.url.startsWith("/reader/");
    const sibling = req.url.startsWith("/sibling/");
    const fresh = req.url.startsWith("/fresh/");
    const asset = reader
      ? (upgraded ? readerAssets : proofAssets).get(req.url.slice("/reader".length))
      : sibling
        ? proofAssets.get(req.url.slice("/sibling".length))
        : fresh
          ? readerAssets.get(req.url.slice("/fresh".length))
          : assets.get(req.url);
    if (req.url.endsWith("/sw.js")) {
      workerRequests.push({ path: req.url, upgraded, at: Date.now(), status: asset ? 200 : 404 });
    }
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, { "Content-Type": asset[0], "Cache-Control": "no-store" })
      .end(req.url.endsWith("/sw.js") ? asset[1].toString("utf8") + workerProbeSource : asset[1]);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let browser;
  try {
    browser = await engine.launchPersistentContext(
      "",
      engine.name() === "chromium"
        ? {
            executablePath:
              process.env.CHROMIUM_PATH ||
              (process.platform === "darwin"
                ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
                : "chromium"),
          }
        : {},
    );
    const origin = "http://127.0.0.1:" + server.address().port;
    const prefix =
      "openpaper-scoped-shell/" + encodeURIComponent(origin + "/reader/") + "/";
    const context = browser;
    let page = await context.newPage();
    setArticleService(async (req, res) => {
      assert.equal(req.url, "/v1/session");
      res.writeHead(401).end();
    });
    await page.goto(origin + "/fresh/");
    await expect(page).toHaveTitle("Openpaper");
    await expect(page.getByRole("main")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Your library", level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Sign in to your library" })).toBeVisible();
    await expect(page.locator("#session-status")).toHaveText("Signed out.");
    await expect(page.locator("article, #saved-account")).toHaveCount(0);
    await checkReaderMark(page, expect);
    const viewport = page.viewportSize();
    const tabKey = engine.name() === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
    await page.setViewportSize({ width: 320, height: 640 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const appearance = page.getByLabel("Appearance");
    await expect(appearance).toBeEnabled();
    await page.getByLabel("Username").focus();
    await expect(page.getByLabel("Username")).toBeFocused();
    await page.keyboard.press(tabKey);
    await expect(page.getByLabel("Password")).toBeFocused();
    await page.keyboard.press(tabKey);
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeFocused();
    await appearance.focus();
    await expect(appearance).toBeFocused();
    await expect.poll(() => appearance.evaluate((node) => getComputedStyle(node).outlineWidth)).toBe("3px");
    await checkContrast(page, [["#appearance", ".account-preferences", "outlineColor"]]);
    await page.setViewportSize(viewport);
    await checkAppearance({ page, context, expect });
    await page.evaluate(async (version) => {
      const registration = await navigator.serviceWorker.ready;
      await registration.unregister();
      await caches.delete("openpaper-scoped-shell/" + encodeURIComponent(registration.scope) + "/" + version);
      localStorage.clear();
    }, version);
    setArticleService(undefined);
    await page.close();
    page = await context.newPage();
    await page.goto(origin);

    if (engine.name() === "chromium") {
      const cdp = await context.newCDPSession(page);
      const { targetInfo } = await cdp.send("Target.getTargetInfo");
      await cdp.send("Storage.overrideQuotaForOrigin", {
        origin,
        quotaSize: 1048576,
        browserContextId: targetInfo.browserContextId,
      });
      assert.equal(
        (await cdp.send("Storage.getUsageAndQuota", { origin })).overrideActive,
        true,
      );
      const quota = await page.evaluate(async () => {
        const { openStore, commitRows, readRow } = await import("/storage.js");
        const db = await openStore("quota", () => {});
        const bytes = new Uint8Array(8 * 1024 * 1024);
        for (let pos = 0; pos < bytes.length; pos += 65536)
          crypto.getRandomValues(bytes.subarray(pos, pos + 65536));
        let failed;
        try {
          for (let round = 0; round < 12; round++) {
            failed = String(round);
            await commitRows(db, ["quota", failed], {
              expected: 0,
              rows: [
                ["cursor", "advanced"],
                ["asset", bytes],
              ],
            });
          }
          return ["unexpected commit", await navigator.storage.estimate()];
        } catch (error) {
          return [
            error.name,
            (await readRow(db, ["quota", failed], "cursor")) === undefined,
          ];
        } finally {
          db.close();
        }
      });
      await cdp.send("Storage.overrideQuotaForOrigin", { origin });
      assert.deepEqual(quota, ["QuotaExceededError", true]);
    }
    await page.evaluate(async () => {
      const s = await import("/scenario.js");
      await s.checkStore();
      await s.checkWasm();
    });
    if (engine.name() === "chromium")
      await page.evaluate(async () => {
        await (await import("/scenario.js")).checkLargeCapture();
      });
    await page.goto(origin + "/reader/");
    await page.locator("article").waitFor();
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await page.reload();
    await context.setOffline(true);
    await page.reload();
    await page.locator("article").waitFor();
    assert.equal(await page.locator("article img").count(), 100);
    await page
      .locator("article img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => image.decode())),
      );
    const edit = JSON.parse(
      (await source("tests/fixtures/wire/valid.ndjson"))
        .split("\n")
        .find((line) => line && JSON.parse(line).payload.Mutation),
    ).payload.Mutation;
    const saved = await page.evaluate(async ({ identity, command }) => {
      const { openStore, readRow } = await import("./storage.js");
      const { applyEdit, initializeStore } = await import("./web.js");
      await initializeStore();
      const db = await openStore("openpaper", () => {});
      const library = identity.destination.library;
      try {
        const receipt = await applyEdit(db, {
          library,
          binding: null,
          identity: null,
          command,
        });
        const state = await readRow(db, ["library", library], "state");
        return [String(receipt.revision), String(state.revision)];
      } finally {
        db.close();
      }
    }, edit);
    assert.deepEqual(saved, ["1", "1"]);
    const confirmed = (await source("tests/fixtures/wire/valid.ndjson"))
      .trim()
      .split("\n")
      .map(JSON.parse)
      .find((frame) => frame.payload.Changes?.changes[0].effect);
    const accounts = await page.evaluate(
      async ({ mutation, confirmed }) => {
        const { openStore, commitRows } = await import("./storage.js");
        const { applyPage } = await import("./web.js");
        const db = await openStore("openpaper", () => {});
        try {
          const replicas = [];
          for (const n of ["2", "3"]) {
            const uuid = n.repeat(8) + "-2222-4222-8222-" + n.repeat(12);
            const local = "library:" + uuid;
            const remote = {
              ...mutation.identity.destination,
              account: "account:" + uuid,
            };
            const { epoch, device, incarnation } = mutation.identity;
            const binding = {
              local,
              remote,
              device,
              epoch,
              incarnation,
              last_sequence: 0,
            };
            await commitRows(db, ["library", local], {
              expected: 0,
              rows: [["binding", JSON.stringify(binding)]],
            });
            const frame = structuredClone(confirmed);
            const item = "item:" + uuid;
            frame.payload.Changes.changes[0].effect.item = item;
            await applyPage(db, {
              binding,
              expectedCursor: null,
              frame: new TextEncoder().encode(JSON.stringify(frame)),
            });
            replicas.push({ local, account: remote.account, item });
          }
          await commitRows(
            db,
            ["library", "library:11111111-1111-4111-8111-111111111111"],
            { expected: 0, rows: [["binding", "{"]] },
          );
          await commitRows(
            db,
            ["library", "library:44444444-4444-4444-8444-444444444444"],
            { expected: 0, rows: [["binding", '{"remote":{}}']] },
          );
          return replicas;
        } finally {
          db.close();
        }
      },
      { mutation: edit, confirmed },
    );
    await page.reload();
    const picker = page.getByRole("combobox", {
      name: "Saved account and library",
    });
    const status = page.locator("#replica-status");
    const contents = page.locator("#replica-items");
    await expect(picker.locator("option")).toHaveCount(3);
    const [a, b] = accounts;
    await picker.selectOption(a.local);
    await expect(contents).toHaveText(a.item);
    await page.getByRole("button", { name: "Create folder" }).click();
    await expect(status).toContainText("Pending edit operation:");
    const original = await status.textContent();
    assert.ok(original.endsWith(a.account + "."));
    await picker.selectOption(b.local);
    await expect(contents).toHaveText(b.item);
    await expect(status).toHaveText("No pending edits for " + b.account + ".");
    await page.reload();
    await picker.selectOption(a.local);
    await expect(contents).toHaveText(a.item);
    await expect(status).toHaveText(original);
    await context.setOffline(false);
    const savedArticle = await saveBeforeShellUpdate({ page, expect, confirmed, setArticleService });
    const sibling = await context.newPage();
    await sibling.goto(origin + "/sibling/");
    await sibling.evaluate(async () =>
      navigator.serviceWorker.ready.then(() => true),
    );
    await sibling.reload();
    const siblingCache =
      "openpaper-scoped-shell/" +
      encodeURIComponent(origin + "/sibling/") +
      "/" +
      originalVersion;
    const scope = origin + "/reader/";
    const timeline = [];
    const watch = await watchUpgrade(page, scope);
    timeline.push({ event: "before update", watch, state: await upgradeState(page, scope) });
    upgraded = true;
    await waitForWaitingShell({ page, context, scope, timeline, workerRequests, expectedCaches: [
      prefix + originalVersion, siblingCache, prefix + version,
    ] });
    assert.deepEqual(await page.evaluate(() => caches.keys()), [
      prefix + originalVersion,
      siblingCache,
      prefix + version,
    ]);
    // Release the old scope explicitly before closing the last reader client.
    await page.goto(origin);
    timeline.push({ event: "old client left scope", state: await upgradeState(page, scope) });
    await page.close();
    const fresh = await context.newPage();
    await fresh.goto(origin);
    timeline.push({ event: "old client closed", state: await upgradeState(fresh, scope) });
    await waitForRetiredShell({ page: fresh, context, expect, scope, timeline, workerRequests, expectedCaches: [siblingCache, prefix + version] });
    assert.deepEqual(await fresh.evaluate(() => caches.keys()), [
      siblingCache,
      prefix + version,
    ]);
    await context.setOffline(true);
    await sibling.reload();
    await sibling.locator("article").waitFor();
    assert.equal(await sibling.locator("article img").count(), 100);
    await sibling
      .locator("article img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => image.decode())),
      );
    await fresh.goto(origin + "/reader/");
    page = fresh;
    await expect(page).toHaveTitle("Openpaper");
    await expect(page.getByRole("heading", { level: 1, name: "Your library" })).toBeVisible();
    await expect(page.locator("article")).toHaveCount(0);
    await checkReaderMark(page, expect);
    await checkOfflineFonts(page);
    await checkLibraryShell(page, expect);
    await checkAfterShellUpdate({ page, expect, saved: savedArticle });
    await sibling.close();
    // Release the synthetic login and preferences before exercising other saved replicas.
    await page.evaluate(() => localStorage.clear());
    setArticleService(undefined);
    await page.reload();
    const restoredPicker = page.getByRole("combobox", { name: "Saved account and library" });
    await expect(restoredPicker.locator("option")).toHaveCount(4);
    await checkStandaloneShell(page, expect);
    await restoredPicker.selectOption(a.local);
    await expect(page.locator("#replica-items")).toHaveText(a.item);
    await expect(page.locator("#replica-status")).toHaveText(original);
    const cached = await page.evaluate(async (name) => {
      return (await (await caches.open(name)).keys()).map((request) => new URL(request.url).pathname);
    }, prefix + version);
    assert.ok(cached.every((path) => !/\/(assets\/|reader\.js$|openpaper_ui)/u.test(path)));
    if (engine.name() === "chromium")
      await checkSearchResponsiveness({ page, context, expect, mutation: edit, confirmed });
    await context.setOffline(false);
    await checkArticleDownload({ page, context, chromium: engine.name() === "chromium", origin, expect, confirmed, setArticleService, tabKey });

    console.log(
      engine.name(),
      context.browser().version(),
      "passed IndexedDB, Wasm, offline reload and waiting update",
    );
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
    if (articleServiceError) throw articleServiceError;
  }
}
