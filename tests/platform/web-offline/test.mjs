import { relative, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { once } from "node:events";

export async function run(engine, expect) {
  const root = new URL("../../../", import.meta.url);
  const source = (path) => readFile(new URL(path, root), "utf8");
  const data = (path) => readFile(new URL(path, root));
  const ts = async (name) =>
    stripTypeScriptTypes(await source("browser/glue/src/" + name + ".ts"));
  const shell = "<!doctype html><title>Store fixtures</title>";
  const worker = await source("target/offline-reader/sw.js");
  const originalVersion = /"version":"([a-f0-9]{64})"/u.exec(worker)[1];
  let version = originalVersion;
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
      "/web.js",
      [
        "text/javascript",
        (await ts("web"))
          .replace('"./storage"', '"/storage.js"')
          .replace(
            '"../../../target/browser-store/openpaper_browser"',
            '"/openpaper_browser.js"',
          ),
      ],
    ],
    ["/storage.js", ["text/javascript", await ts("storage")]],
    [
      "/frames",
      ["application/json", await source("tests/fixtures/wire/valid.ndjson")],
    ],
    [
      "/openpaper_browser.js",
      [
        "text/javascript",
        await source("target/browser-store/openpaper_browser.js"),
      ],
    ],
    [
      "/openpaper_browser_bg.wasm",
      [
        "application/wasm",
        await data("target/browser-store/openpaper_browser_bg.wasm"),
      ],
    ],
  ]);
  const packaged = new URL("target/offline-reader/", root);
  const types = {
    html: "text/html",
    css: "text/css",
    js: "text/javascript",
    wasm: "application/wasm",
    png: "image/png",
    txt: "text/plain",
  };
  for (const entry of await readdir(packaged, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = relative(
      fileURLToPath(packaged),
      join(entry.parentPath, entry.name),
    );
    assets.set("/reader/" + path, [
      types[path.split(".").at(-1)],
      await readFile(new URL(path, packaged)),
    ]);
  }
  assets.set("/reader/", assets.get("/reader/index.html"));
  const server = createServer((req, res) => {
    const asset =
      req.url === "/reader/sw.js"
        ? ["text/javascript", worker.replace(originalVersion, version)]
        : assets.get(req.url.replace(/^\/sibling\//u, "/reader/"));
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, { "Content-Type": asset[0], "Cache-Control": "no-store" })
      .end(asset[1]);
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
    const page = await context.newPage();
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
    const accounts = await page.evaluate(async (mutation) => {
      const { openStore } = await import("./storage.js");
      const { applyEdit } = await import("./web.js");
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
          const identity = {
            ...mutation.identity,
            destination: remote,
            operation: "operation:" + uuid,
          };
          const binding = {
            local,
            remote,
            device: identity.device,
            epoch: identity.epoch,
            incarnation: identity.incarnation,
            last_sequence: 0,
          };
          await applyEdit(db, {
            library: local,
            binding,
            identity,
            command: mutation.command,
          });
          replicas.push({
            local,
            account: remote.account,
            operation: identity.operation,
          });
        }
        return replicas;
      } finally {
        db.close();
      }
    }, edit);
    await page.reload();
    const picker = page.getByRole("combobox", {
      name: "Saved account and library",
    });
    await expect(picker).toBeEnabled();
    for (const selected of [accounts[0], accounts[1], accounts[0]]) {
      await picker.selectOption(selected.local);
      await expect(page.locator("#replica-status")).toHaveText(
        "Pending edit " + selected.operation + " for " + selected.account + ".",
      );
    }
    await context.setOffline(false);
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
    version = "f".repeat(64);
    await page.evaluate(async () => {
      const r = await navigator.serviceWorker.ready;
      await r.update();
    });
    await page.waitForFunction(async () =>
      Boolean((await navigator.serviceWorker.ready).waiting),
    );
    assert.deepEqual(await page.evaluate(() => caches.keys()), [
      prefix + originalVersion,
      siblingCache,
      prefix + version,
    ]);
    await page.close();
    const fresh = await context.newPage();
    await fresh.goto(origin);
    await expect
      .poll(async () => fresh.evaluate(() => caches.keys()), { timeout: 15000 })
      .toEqual([siblingCache, prefix + version]);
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
    await fresh.locator("article").waitFor();

    console.log(
      engine.name(),
      context.browser().version(),
      "passed IndexedDB, Wasm, offline reload and waiting update",
    );
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
}
