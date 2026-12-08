// Run the isolated IndexedDB adapter with its compiled Rust WebAssembly core.
import {workerMemory} from "./memory.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes, createRequire } from "node:module";

const root = new URL("../../../", import.meta.url);
const require = createRequire(new URL("../reader-proof/package.json", import.meta.url));
const engine = process.env.SEARCH_BROWSER ?? "chromium";
const launcher = require("playwright")[engine];
const store = stripTypeScriptTypes(await readFile(new URL("browser/glue/src/search-store.ts", root), "utf8"))
  .replace("../../../target/search-browser/openpaper_search", "./openpaper_search.js");
const resources = new Map([
  ["/", ["text/html", "<!doctype html><title>Openpaper search proof</title>"]],
  ["/store.js", ["text/javascript", store]],
]);
for (const file of ["openpaper_search.js", "openpaper_search_bg.wasm"]) {
  resources.set("/" + file, [file.endsWith(".wasm") ? "application/wasm" : "text/javascript", await readFile(new URL("target/search-browser/" + file, root))]);
}
resources.set("/scenario.js", ["text/javascript", await readFile(new URL("./scenario.js", import.meta.url))]);
const server = createServer((req, res) => {
  const entry = resources.get(req.url);
  if (!entry) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "Content-Type": entry[0] }).end(entry[1]);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  browser = await launcher.launch({executablePath: process.env.SEARCH_BROWSER_PATH});
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("http://127.0.0.1:" + server.address().port);
  const ready = page.waitForEvent("worker");
  await page.evaluate(() => {
    const worker = new Worker("./scenario.js", {type: "module"});
    globalThis.runSearchProof = (phase) => new Promise((resolve, reject) => {
      worker.onmessage = ({data}) => data.error ? reject(new Error(data.error)) : resolve(data.result);
      worker.onerror = (event) => reject(new Error(event.message));
      worker.postMessage(phase);
    });
  });
  await ready;
  const measure = engine === "chromium" ? await workerMemory(browser) : (action) => action();
  const init = await measure(() => page.evaluate(async () => {
    const gaps = [];
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      gaps.push(now-last);
      last=now;
    }, 16);
    try {
      const summary = await globalThis.runSearchProof("seed");
      gaps.sort((a,b)=>a-b);
      return {...summary, mainThreadTimerP95Ms:gaps[Math.floor(gaps.length*0.95)]};
    } finally {clearInterval(timer);}
  }));
  await context.setOffline(true);
  const resources = {};
  for (const phase of ["legacy","atomic","dense","fullscan","race"]) {
    resources[phase] = await measure(()=>page.evaluate((key)=>globalThis.runSearchProof(key), phase));
  }
  console.log(JSON.stringify(resources));
  assert.match(resources.race.scan, /changed|stale/i);
  const measured = await page.evaluate(() => globalThis.runSearchProof("offline"));
  assert.ok(measured.firstHit.item.endsWith("000000000000"));
  assert.ok(measured.secondHit.item.endsWith("0000000003e6"));
  assert.deepEqual(measured.firstHit.ranges[1].range,["2","12"]);
  assert.equal(measured.notes.ranges[0].field,"note");
  assert.ok(measured.staleCursorRejected && measured.staleBatchRejected);
  assert.equal(measured.updated,1);
  assert.ok(measured.nextItem.endsWith("0000000007cc"));
  assert.equal(measured.recovered,1);
  assert.equal(measured.obsolete,0);
  console.log(JSON.stringify({engine,version:browser.version(),...init,queryMs:measured.queryMs,hostileMs:measured.hostileMs}));
} finally {
  await browser?.close();
  server.close();
}
