// Exercise the packaged capture modules on a loopback origin without extension privileges.
import { verifyPopup } from "./popup.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";
import { chromium } from "../../../browser/glue/node_modules/playwright/index.mjs";
const app = new URL("../../../target/extension/chrome/", import.meta.url);
const engines = ["chrome", "firefox"];
const packageRoot = (engine) => new URL("../" + engine + "/", app);
const inventory = async (engine) => (await readdir(packageRoot(engine), { recursive: true })).sort();
const before = await Promise.all(engines.map(inventory));
const sibling = await mkdtemp(fileURLToPath(new URL("../preserve-", app)));
try {
  const marker = join(sibling, "unrelated-output.txt");
  await writeFile(marker, "keep");
  for (const engine of engines) {
    const output = packageRoot(engine);
    await writeFile(new URL("obsolete.js", output), "retired module");
    await mkdir(new URL("retired-assets/", output));
    await writeFile(new URL("retired-assets/obsolete.txt", output), "retired asset");
  }
  execFileSync(process.execPath, [fileURLToPath(new URL("../../../browser/glue/build-extension.mjs", import.meta.url))], { stdio: "inherit" });
  assert.deepEqual(await Promise.all(engines.map(inventory)), before);
  assert.equal(await readFile(marker, "utf8"), "keep");
} finally {
  await rm(sibling, { recursive: true, force: true });
}
// Every runtime file is identical in the two packages; only manifests vary by engine.
assert.deepEqual(before[0], before[1]);
for (const name of before[0].filter((file) => file !== "manifest.json")) {
  const chrome = new URL(name, packageRoot("chrome"));
  if ((await stat(chrome)).isFile())
    assert.deepEqual(await readFile(chrome), await readFile(new URL(name, packageRoot("firefox"))), name);
}
for (const engine of engines) {
  for (const name of ["fonts.css", "newsreader.woff2", "newsreader.txt", "dm-sans.woff2", "dm-sans.txt"]) {
    assert.deepEqual(
      await readFile(new URL(name, packageRoot(engine))),
      await readFile(new URL("../../../browser/glue/" + name, import.meta.url)),
      engine + " packaged " + name,
    );
  }
  const url = new URL("../" + engine + "/manifest.json", app);
  const manifest = JSON.parse(await readFile(url, "utf8"));
  assert.deepEqual(manifest.action.default_icon, manifest.icons);
  assert.deepEqual(Object.keys(manifest.icons), ["16", "32", "48", "128"]);
  for (const [size, name] of Object.entries(manifest.icons)) {
    const bytes = await readFile(new URL(name, packageRoot(engine)));
    assert.equal(bytes.toString("hex", 0, 8), "89504e470d0a1a0a");
    assert.equal(bytes.readUInt32BE(16), Number(size));
    assert.equal(bytes.readUInt32BE(20), Number(size));
  }
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting"]);
  assert.deepEqual(manifest.optional_permissions, ["nativeMessaging"]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.content_scripts, undefined);
  if (engine === "firefox") {
    assert.equal(manifest.incognito, "not_allowed");
    assert.deepEqual(manifest.browser_specific_settings, {
      gecko: {
        id: "capture@openpaper.local",
        strict_min_version: "140.0",
        data_collection_permissions: {
          required: ["none"],
          optional: ["browsingActivity", "websiteContent"],
        },
      },
      gecko_android: { strict_min_version: "142.0" },
    });
  } else {
    assert.equal(manifest.incognito, undefined);
    assert.equal(manifest.browser_specific_settings, undefined);
  }
  assert.equal(manifest.background.type, "module");
  assert.deepEqual(
    engine === "chrome"
      ? manifest.background.service_worker
      : manifest.background.scripts,
    engine === "chrome" ? "background.js" : ["background.js"],
  );
}
const fixture =
  '<article><p>Public text 😀</p><form>FORMSECRET<input value="VALUESECRET"></form><span hidden>HIDDENSECRET</span><div contenteditable>EDITSECRET</div><script type="application/json">STATESECRET</script><iframe srcdoc="FRAMESECRET"></iframe></article>';
const server = createServer(async (req, res) => {
  const name = new URL(req.url, "http://localhost").pathname.slice(1);
  if (!name) {
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end(fixture);
    return;
  }
  if (name === "popup.html") {
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end(await readFile(new URL(name, app)));
    return;
  }
  const media = { js: "text/javascript", wasm: "application/wasm", css: "text/css", woff2: "font/woff2" };
  const match = /^[a-z_-]+\.(js|wasm|css|woff2)$/.exec(name);
  if (!match) {
    res.writeHead(404).end();
    return;
  }
  try {
    res.setHeader(
      "Content-Type",
      media[match[1]],
    );
    res.end(await readFile(new URL(name, app)));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const profile = await mkdtemp(join(tmpdir(), "openpaper-extension-modules-"));
const url = "http://127.0.0.1:" + server.address().port + "/?token=QUERYSECRET";
const launch = () =>
  chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: process.env.OPENPAPER_CHROMIUM ?? "/usr/bin/chromium",
    args: ["--disable-dev-shm-usage"],
  });
let context;
try {
  context = await launch();
  let page = await context.newPage();
  await page.goto(url);
  const saved = await page.evaluate(async () => {
    const { openLibrary } = await import("./client.js");
    const { stagePage } = await import("./extension-capture.js");
    const { readActivePage } = await import("./extension-page.js");
    const range = document.createRange();
    range.selectNodeContents(document.querySelector("p").firstChild);
    window.getSelection().addRange(range);
    const source = readActivePage();
    const { db, library } = await openLibrary();
    const id = await stagePage(db, library, source);
    return { source, id, library };
  });
  assert.equal(saved.source.text, "Public text 😀");
  assert.deepEqual(saved.source.selections, [
    { quote: "Public text 😀", range: ["0", "13"] },
  ]);
  assert.equal(saved.source.url, new URL("/", url).href);
  assert.equal(
    await page.evaluate(async () => {
      const { readActivePage } = await import("./extension-page.js");
      document.designMode = "on";
      try {
        readActivePage();
        return false;
      } catch (error) {
        return error.message.includes("Editable document");
      }
    }),
    true,
  );
  let previous;
  for (let restart = 0; restart < 2; restart++) {
    await context.close();
    context = await launch();
    page = await context.newPage();
    await page.goto(url);
    const receipt = await page.evaluate(async () => {
      const { openLibrary, replay } = await import("./client.js");
      const { db } = await openLibrary();
      const [bytes] = await replay(db);
      return JSON.parse(new TextDecoder().decode(bytes)).payload.Receipt;
    });
    assert.equal(receipt.capture, saved.id);
    assert.equal(receipt.destination.Local, saved.library);
    if (previous) assert.deepEqual(receipt, previous);
    previous = receipt;
  }
  await verifyPopup(page, url, previous);
  console.log(
    "Chromium",
    context.browser().version(),
    "packaged modules: capture across two restarts, editable-document exclusion, popup recovery, receipt history and attachment lifecycle",
  );
} finally {
  await context?.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(profile, { recursive: true, force: true });
}
