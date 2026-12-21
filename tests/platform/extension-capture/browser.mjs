// Exercise the packaged capture modules on a loopback origin without extension privileges.
import { verifyPopup } from "./popup.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { chromium } from "../../../browser/glue/node_modules/playwright/index.mjs";
const app = new URL("../../../target/extension/chrome/", import.meta.url);
for (const engine of ["chrome", "firefox"]) {
  const url = new URL("../" + engine + "/manifest.json", app);
  const manifest = JSON.parse(await readFile(url, "utf8"));
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting"]);
  assert.deepEqual(manifest.optional_permissions, ["nativeMessaging"]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.content_scripts, undefined);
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
  if (!/^[a-z_-]+\.(?:js|wasm)$/.test(name)) {
    res.writeHead(404).end();
    return;
  }
  try {
    res.setHeader(
      "Content-Type",
      name.endsWith(".wasm") ? "application/wasm" : "text/javascript",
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
