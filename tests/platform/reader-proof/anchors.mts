// Run with the same Playwright installation as the reader proof.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = new URL("../../../", import.meta.url);
const bindings = new URL("target/selection-browser/", root);
const ts = createRequire(new URL("browser/glue/package.json", root))("typescript");
execFileSync("cargo", ["build", "--locked", "-p", "openpaper-content", "--lib", "--release", "--target", "wasm32-unknown-unknown"], {cwd: root, stdio: "inherit"});
execFileSync("wasm-bindgen", ["--target", "web", "--out-dir", fileURLToPath(bindings), "target/wasm32-unknown-unknown/release/openpaper_content.wasm"], {cwd: root, stdio: "inherit"});
const html = "<article><!-- origin --><p>é🙂&amp;</p><p>漢字</p><p><!-- leading --><span></span>漢字<b><i></i><!-- nested --></b><!-- trailing --></p></article><article><p>漢字</p></article>";
const paragraphHtml = "<article><p>A</p><p>BC</p></article>";
const files = new Map([
  ["/", ["text/html; charset=utf-8", html]],
  ["/paragraph-edges", ["text/html; charset=utf-8", paragraphHtml]],
  ["/selection.js", ["text/javascript", ts.transpileModule(readFileSync(new URL("browser/glue/src/selection.ts", root), "utf8"), {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext}}).outputText]],
  ["/openpaper_content.js", ["text/javascript", readFileSync(new URL("openpaper_content.js", bindings))]],
  ["/openpaper_content_bg.wasm", ["application/wasm", readFileSync(new URL("openpaper_content_bg.wasm", bindings))]],
]);
const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
try {
  const page = await browser.newPage();
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const asset = url.origin === "https://reader.test" && files.get(url.pathname);
    if (!asset) return await route.abort();
    await route.fulfill({contentType: asset[0], body: asset[1]});
  });
  await page.goto("https://reader.test/");
  const result = await page.evaluate(async (snapshot) => {
    const {captureSelection} = await import("/selection.js");
    const wasm = await import("/openpaper_content.js");
    await wasm.default();
    const root = document.querySelector("article");
    const paragraphs = root.querySelectorAll("p");
    const range = document.createRange();
    range.setStart(paragraphs[0].firstChild, 2);
    range.setEnd(paragraphs[1].firstChild, 1);
    const selection = getSelection();
    selection.addRange(range);
    const bytes = new TextEncoder().encode(snapshot);
    const acquisition = {
      mime: document.contentType + "; charset=" + document.characterSet,
      provenance: "proof",
      observed_url: location.href,
      byte_limit: 4096,
    };
    const prepared = wasm.prepare_browser_revision(bytes, JSON.stringify(acquisition));
    const capture = (points) => prepared.capture_dom_selection(points);
    const firstSelector = captureSelection(root, selection.getRangeAt(0), capture);
    const first = JSON.parse(firstSelector);
    const exact = JSON.parse(prepared.resolve_dom_selection(prepared, firstSelector));
    const otherRevision = wasm.prepare_browser_revision(bytes, JSON.stringify({
      ...acquisition,
      observed_url: location.href + "other",
    }));
    let foreignRevisionRejected = false;
    try { prepared.resolve_dom_selection(otherRevision, firstSelector); }
    catch { foreignRevisionRejected = true; }
    otherRevision.free();
    range.selectNodeContents(paragraphs[2]);
    const repeated = JSON.parse(captureSelection(root, range, capture));
    range.setStart(paragraphs[2], 0);
    range.setEnd(paragraphs[2], 2);
    let textlessRejected = false;
    try { captureSelection(root, range, capture); } catch { textlessRejected = true; }
    range.setEnd(paragraphs[2], paragraphs[2].childNodes.length);
    range.setStart(paragraphs[0].firstChild, 3);
    let splitRejected = false;
    try { captureSelection(root, range, capture); } catch { splitRejected = true; }
    const other = document.querySelectorAll("article")[1];
    range.selectNodeContents(other.firstChild);
    let otherRejected = false;
    try { captureSelection(other, range, capture); } catch { otherRejected = true; }
    prepared.free();
    return [
      otherRejected, first.quote, first.range, repeated.quote, repeated.range,
      splitRejected, exact, foreignRevisionRejected, textlessRejected,
    ];
  }, html);
  assert.deepEqual(result, [
    true, "🙂&\n漢", ["2","6"], "漢字", ["8","10"], true,
    {Exact:["2","6"]}, true, true,
  ]);
  const drift = await page.evaluate(async (snapshot) => {
    const {captureSelection} = await import("/selection.js");
    const wasm = await import("/openpaper_content.js");
    const root = document.querySelector("article");
    const [first, middle, last] = root.querySelectorAll("p");
    const range = document.createRange();
    range.setStart(first.firstChild, 2);
    range.setEnd(last.childNodes[2], 1);
    const prepared = wasm.prepare_browser_revision(
      new TextEncoder().encode(snapshot),
      JSON.stringify({mime: "text/html; charset=utf-8", provenance: "manual", byte_limit: 4096}),
    );
    try {
      const capture = (points) => prepared.capture_dom_selection(points);
      const valid = JSON.parse(captureSelection(root, range, capture));
      middle.firstChild.data = "別文";
      let rejected = false;
      try { captureSelection(root, range, capture); } catch { rejected = true; }
      return {quote: valid.quote, offsets: valid.range, rejected};
    } finally {
      prepared.free();
    }
  }, html);
  assert.deepEqual(drift, {quote: "🙂&\n漢字\n漢", offsets: ["2", "9"], rejected: true});
  const exclusions = await page.evaluate(async () => {
    const {captureSelection} = await import("/selection.js");
    const wasm = await import("/openpaper_content.js");
    const snapshot = "<article><p>A</p><p hidden><b>secret</b></p><nav>links</nav><p>B</p><p>C</p></article>";
    document.body.innerHTML = snapshot;
    const root = document.querySelector("article");
    const [first, hidden, nav, middle, last] = root.children;
    const range = document.createRange();
    range.setStart(first.firstChild, 0);
    range.setEnd(last.firstChild, 1);
    const prepared = wasm.prepare_browser_revision(
      new TextEncoder().encode(snapshot),
      JSON.stringify({mime: "text/html; charset=utf-8", provenance: "manual", byte_limit: 4096}),
    );
    try {
      const read = () => {
        try {
          return JSON.parse(captureSelection(root, range, points => prepared.capture_dom_selection(points))).quote;
        } catch { return null; }
      };
      const original = read();
      hidden.hidden = false;
      const revealed = read();
      hidden.hidden = true;
      middle.hidden = true;
      const concealed = read();
      middle.hidden = false;
      root.hidden = true;
      const ancestor = read();
      root.hidden = false;
      const restored = read();
      middle.append("inserted");
      const inserted = read();
      middle.lastChild.remove();
      middle.firstChild.data = "changed";
      const changed = read();
      middle.firstChild.data = "B";
      hidden.append(nav.firstChild);
      const moved = read();
      return {original, revealed, concealed, ancestor, restored, inserted, changed, moved};
    } finally {
      prepared.free();
    }
  });
  assert.deepEqual(exclusions, {
    original: "A\nB\nC", revealed: null, concealed: null, ancestor: null,
    restored: "A\nB\nC", inserted: null, changed: null, moved: null,
  });
  await page.goto("https://reader.test/paragraph-edges");
  const paragraphEdges = await page.evaluate(async (snapshot) => {
    const {captureSelection} = await import("/selection.js");
    const wasm = await import("/openpaper_content.js");
    await wasm.default();
    const root = document.querySelector("article");
    const [first, second] = root.querySelectorAll("p");
    const prepared = wasm.prepare_browser_revision(
      new TextEncoder().encode(snapshot),
      JSON.stringify({
        mime: document.contentType + "; charset=" + document.characterSet,
        provenance: "proof",
        observed_url: location.href,
        byte_limit: 4096,
      }),
    );
    const capture = (points) => prepared.capture_dom_selection(points);
    const range = document.createRange();
    const selected = (start, end) => {
      range.setStart(first.firstChild, start);
      range.setEnd(second.firstChild, end);
      const {quote, range: offsets} = JSON.parse(captureSelection(root, range, capture));
      return [quote, offsets];
    };
    const leading = selected(1, 1);
    const trailing = selected(0, 0);
    let separatorOnlyRejected = false;
    try { selected(1, 0); } catch { separatorOnlyRejected = true; }
    prepared.free();
    return {leading, trailing, separatorOnlyRejected};
  }, paragraphHtml);
  console.log(JSON.stringify({engine:browser.version(), cases:result, paragraphEdges}));
  assert.deepEqual(paragraphEdges, {
    leading: ["\nB", ["1","3"]],
    trailing: ["A\n", ["0","2"]],
    separatorOnlyRejected: true,
  });
} finally {
  await browser.close();
}
