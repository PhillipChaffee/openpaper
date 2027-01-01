import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { env } from "node:process";
import { test } from "node:test";
import { chromium } from "playwright";
import { stripTypeScriptTypes } from "node:module";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { pathToFileURL, URL } from "node:url";

const url = "https://example.test/story";
const fixture = `<article><p>😀 again</p><span>safe </span><em>inline</em><button>private control</button><i>again 😀</i><input value="private field"></article>`;
const projection = "😀 again\nsafe \ninline\nagain 😀";
function target(start, end, text = projection) {
  return {
    url,
    length: Buffer.byteLength(text),
    blob: createHash("sha256").update(text).digest("hex"),
    start,
    end,
  };
}

test("packaging rejects a computed dynamic import inside the isolated function", async (t) => {
  const directory = await mkdtemp(
    new URL("./.passage-module-fixture-", import.meta.url),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const location = pathToFileURL(directory + "/");
  const packager = new URL("package-modules.mjs", location);
  await cp(new URL("./package-modules.mjs", import.meta.url), packager);
  await mkdir(new URL("src/", location));
  await writeFile(
    new URL("src/extension-passage.ts", location),
    "export async function selectSavedPassage(specifier: string) { return import(specifier); }",
  );
  const fixturePackager = await import(packager);
  await assert.rejects(
    fixturePackager.packageModules(location, ["extension-passage"]),
    /[Ii]mport/,
  );
});

test("serialized adapters on a synthetic HTTPS document in Chromium's isolated world", async (t) => {
  await import("./build-extension.mjs");
  const output = new URL("../../target/extension/chrome/", import.meta.url);
  const passageUrl = new URL("extension-passage.js", output);
  assert.deepEqual(
    await readFile(passageUrl),
    await readFile(new URL("../firefox/extension-passage.js", output)),
  );
  const captureUrl = new URL("extension-page.js", output);
  const originalCapture = await readFile(
    new URL("./src/extension-page.ts", import.meta.url),
    "utf8",
  );
  assert.equal(
    await readFile(captureUrl, "utf8"),
    stripTypeScriptTypes(originalCapture),
  );
  const { readActivePage } = await import(captureUrl);
  const { selectSavedPassage } = await import(passageUrl);
  const browser = await chromium.launch({
    executablePath: env.OPENPAPER_CHROMIUM,
    args: [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  const messages = [];
  page.on("console", (message) => messages.push(message.text()));
  const requests = [];
  await context.route("**/*", (route) => {
    requests.push(route.request().url());
    return route.fulfill({
      contentType: "text/html;charset=utf-8",
      body: fixture,
    });
  });
  await page.goto(url + "?variant=2#part");
  const cdp = await context.newCDPSession(page);
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId: contextId } = await cdp.send(
    "Page.createIsolatedWorld",
    {
      frameId: frameTree.frame.id,
      worldName: "openpaper-fixture",
    },
  );
  const run = async (expression) => {
    const response = await cdp.send("Runtime.evaluate", {
      expression,
      contextId,
      awaitPromise: true,
      returnByValue: true,
    });
    assert.equal(response.exceptionDetails, undefined);
    return response.result.value;
  };
  const capture = () => run(`(${readActivePage.toString()})()`);
  const dispatch = async () => ({
    addressHash: createHash("sha256").update(page.url()).digest("hex"),
    ...(await run(
      "({ timeOrigin: performance.timeOrigin, entryId: window.navigation?.currentEntry?.id ?? null })",
    )),
  });
  const restore = async (value, proof = dispatch()) =>
    run(
      `(${selectSavedPassage.toString()})(${JSON.stringify(value)}, ${JSON.stringify(await proof)})`,
    );
  const selected = () => run("window.getSelection().toString()");
  const last = projection.lastIndexOf("again");
  const verified = target(last, projection.length);
  const originalMarkup = await run("document.body.innerHTML");
  await run("globalThis.realDigest = crypto.subtle.digest.bind(crypto.subtle)");
  t.beforeEach(async () => {
    await run(`document.designMode = "off"; document.body.innerHTML = ${JSON.stringify(originalMarkup)};
      history.replaceState(null, "", "/story"); crypto.subtle.digest = realDigest;
      { const node = document.querySelector("i").firstChild;
      getSelection().setBaseAndExtent(node, 0, node, node.length); }`);
  });
  t.afterEach(async () => {
    const watched = new Set([
      "visibilitychange",
      "pagehide",
      "currententrychange",
      "popstate",
      "hashchange",
    ]);
    for (const expression of ["document", "window", "window.navigation"]) {
      const { result } = await cdp.send("Runtime.evaluate", {
        expression,
        contextId,
      });
      const { listeners } = await cdp.send("DOMDebugger.getEventListeners", {
        objectId: result.objectId,
      });
      assert.deepEqual(
        listeners.filter((listener) => watched.has(listener.type)),
        [],
      );
      await cdp.send("Runtime.releaseObject", { objectId: result.objectId });
    }
  });
  assert.equal((await capture()).text, projection);
  await t.test(
    "selects the second occurrence and round trips an emoji",
    async () => {
      await run(`getSelection().removeAllRanges();
        Object.defineProperty(document.querySelector("button").firstChild, "textContent", {get() { throw new Error("Private text was read"); }});
        Object.defineProperty(document.querySelector("input"), "value", {get() { throw new Error("Private value was read"); }});
        globalThis.writes = 0;
        globalThis.watcher = new MutationObserver(records => { writes += records.length; });
        watcher.observe(document, { childList:true, subtree:true, attributes:true, characterData:true });`);
      assert.equal(await restore(verified), true);
      assert.equal(await selected(), "again 😀");
      assert.equal(await run("watcher.disconnect(); writes"), 0);
      assert.equal(
        await run("getSelection().anchorNode.parentElement.tagName"),
        "I",
      );
      assert.equal((await capture()).selections[0].quote, "again 😀");
    },
  );
  await t.test(
    "selects a safe inline boundary with the capture's synthetic separator",
    async () => {
      assert.equal(
        await restore(
          target(projection.indexOf("safe"), projection.indexOf("inline") + 6),
        ),
        true,
      );
      assert.equal(await selected(), "safe inline");
      assert.equal((await capture()).selections[0].quote, "safe \ninline");
    },
  );
  await t.test(
    "round trips an emoji passage across exactly one rendered ASCII space",
    async () => {
      const markup = "<span>😀 one</span> <em>two</em>";
      await run(`document.querySelector("article").innerHTML = ${JSON.stringify(markup)};
      const first = document.querySelector("span").firstChild, last = document.querySelector("em").firstChild;
      getSelection().setBaseAndExtent(first, 0, last, 3);`);
      const saved = await capture();
      assert.equal(saved.text, "😀 one\ntwo");
      assert.deepEqual(saved.selections, [
        { quote: saved.text, range: ["0", "9"] },
      ]);
      await run("getSelection().removeAllRanges()");
      assert.equal(
        await restore(target(0, saved.text.length, saved.text)),
        true,
      );
      assert.equal(await selected(), "😀 one two");
      assert.deepEqual((await capture()).selections, saved.selections);
    },
  );
  await t.test(
    "refuses omitted space that is invisible, excluded, unselectable or longer than one ASCII space",
    async () => {
      const text = "one\ntwo";
      for (const [gap, style] of [
        ["  ", ""],
        ["\t", ""],
        ["&nbsp;", ""],
        ["<span hidden> </span>", ""],
        ["<button> </button>", ""],
        ["<span style='user-select:none'> </span>", ""],
        [" ", "font-size:0"],
        [" ", "user-select:none"],
      ]) {
        const markup = `<div style="${style}"><span style="font-size:16px;user-select:text">one</span>${gap}<em style="font-size:16px;user-select:text">two</em></div>`;
        await run(`document.querySelector("article").innerHTML = ${JSON.stringify(markup)};
        { const one = document.querySelector("span").firstChild; getSelection().setBaseAndExtent(one,0,one,3); }`);
        assert.equal((await capture()).text, text);
        assert.equal(await restore(target(0, text.length, text)), false);
        assert.equal(await selected(), "one");
      }
    },
  );
  await t.test(
    "keeps existing selection for unverified, unmappable and private ranges",
    async () => {
      assert.equal(await restore(verified), true);
      for (const candidate of [
        { ...verified, url: url + "-changed" },
        { ...verified, length: verified.length + 1 },
        { ...verified, blob: "0".repeat(64) },
        target(0, 1),
        target(0, last + 2),
        target(-1, 2),
        target(0, projection.length + 1),
        target(last, last),
        target(last + 0.5, verified.end),
        target(last - 1, last),
      ]) {
        assert.equal(await restore(candidate), false);
        assert.equal(await selected(), "again 😀");
      }
    },
  );
  await t.test(
    "declines a live projection that changes during the digest",
    async () => {
      await run(`crypto.subtle.digest = async (...args) => {
        const hash = await realDigest(...args);
        if (new TextDecoder().decode(args[1]) !== location.href) document.querySelector("p").firstChild.replaceData(0, 2, "xx");
        return hash;
      };`);
      assert.equal(await restore(verified), false);
      assert.equal(await selected(), "again 😀");
      await run(
        `crypto.subtle.digest = realDigest; document.querySelector("p").firstChild.replaceData(0, 2, "😀");`,
      );
    },
  );
  await t.test(
    "refuses hidden and nonselectable content while preserving the native range",
    async () => {
      const inline = target(
        projection.indexOf("safe"),
        projection.indexOf("inline") + 6,
      );
      for (const markup of [
        "<span hidden></span>",
        "<span style='opacity:0'></span>",
        "<input type=password>",
        "<span contenteditable></span>",
      ]) {
        await run(
          `document.querySelector("em").insertAdjacentHTML("beforebegin", ${JSON.stringify(markup)})`,
        );
        assert.equal(await restore(inline), false);
        assert.equal(await selected(), "again 😀");
        await run('document.querySelector("em").previousSibling.remove()');
      }
      await run('document.querySelector("span").style.userSelect = "none"');
      assert.equal(
        await restore(
          target(projection.indexOf("safe"), projection.indexOf("safe") + 4),
        ),
        false,
      );
      assert.equal(await selected(), "again 😀");
      await run('document.querySelector("span").removeAttribute("style")');
    },
  );
  await page.evaluate(`
    document.addEventListener("fixture-address-round-trip", () => {
      const original = location.href;
      history.replaceState(null, "", "?temporary");
      history.replaceState(null, "", original);
    }, { once:true });
  `);
  const hideDocument =
    'Object.defineProperty(document, "visibilityState", { value:"hidden", configurable:true });';
  for (const [label, atEntry, duringDigest, duringScroll] of [
    [
      "query change during hashing",
      "",
      'history.replaceState(null, "", "?changed")',
      "",
    ],
    [
      "fragment change during hashing",
      "",
      'history.replaceState(null, "", "#changed")',
      "",
    ],
    [
      "a main-world replaceState round trip during hashing",
      "",
      'document.dispatchEvent(new Event("fixture-address-round-trip"))',
      "",
    ],
    [
      "a simulated hidden-visible round trip during hashing",
      "",
      `${hideDocument}
      document.dispatchEvent(new Event("visibilitychange"));
      delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange"));`,
      "",
    ],
    [
      "a simulated pagehide during hashing",
      "",
      'window.dispatchEvent(new Event("pagehide"))',
      "",
    ],
    ["simulated hidden document at entry", hideDocument, "", ""],
    ["simulated tab hiding during hashing", "", hideDocument, ""],
    ["simulated tab hiding immediately before selection", "", "", hideDocument],
  ]) {
    await t.test("preserves the native selection on " + label, async () => {
      await run(`globalThis.originalScroll = Element.prototype.scrollBy;
        globalThis.digestCalls = 0;
        crypto.subtle.digest = async (...args) => {
          digestCalls++; const result = await realDigest(...args); if (digestCalls === 2) { ${duringDigest} } return result;
        };
        Element.prototype.scrollBy = function(...args) { originalScroll.apply(this,args); ${duringScroll} };
        ${atEntry}`);
      try {
        const result = await restore(target(0, 2));
        const native = await run(`(() => {
          const sel = getSelection(), original = document.querySelector("i").firstChild;
          return [sel.anchorNode === original, sel.anchorOffset, sel.focusNode === original, sel.focusOffset, sel.toString()];
        })()`);
        assert.deepEqual(
          [result, ...native],
          [false, true, 0, true, "again 😀".length, "again 😀"],
        );
        assert.equal(await run("digestCalls"), atEntry ? 0 : 2);
      } finally {
        await run(
          "delete document.visibilityState; Element.prototype.scrollBy = originalScroll; crypto.subtle.digest = realDigest",
        );
      }
    });
  }
  await t.test(
    "accepts the canonical target while the existing query and fragment stay fixed",
    async () => {
      await run('history.replaceState(null, "", "?stable#stable");');
      assert.equal(await restore(target(0, 2)), true);
      assert.equal(await selected(), "😀");
    },
  );
  await t.test(
    "restores without the Navigation API and cancels on fallback history events",
    async () => {
      await run(
        'globalThis.restoreNavigation = Object.getOwnPropertyDescriptor(window, "navigation"); Object.defineProperty(window, "navigation", {configurable:true,value:undefined}); void 0',
      );
      try {
        assert.equal(await restore(verified), true);
        for (const type of ["popstate", "hashchange"]) {
          await run(
            `crypto.subtle.digest = async (...args) => { const hash = await realDigest(...args); dispatchEvent(new Event("${type}")); return hash; }`,
          );
          assert.equal(await restore(target(0, 2)), false);
          assert.equal(await selected(), "again 😀");
        }
      } finally {
        await run(
          'delete window.navigation; if (restoreNavigation) Object.defineProperty(window, "navigation", restoreNavigation); crypto.subtle.digest = realDigest',
        );
      }
    },
  );
  await t.test(
    "rechecks the canonical URL, reader state, and visible projection after hashing",
    async () => {
      for (const [change, undo] of [
        [
          'history.replaceState(null, "", "/other")',
          'history.replaceState(null, "", "/story")',
        ],
        [
          'document.documentElement.dataset.openpaperReader = ""',
          "delete document.documentElement.dataset.openpaperReader",
        ],
        [
          'document.querySelector("span").hidden = true',
          'document.querySelector("span").hidden = false',
        ],
        ['document.designMode = "on"', 'document.designMode = "off"'],
      ]) {
        await run(
          `crypto.subtle.digest = async (...args) => { const hash = await realDigest(...args); if (new TextDecoder().decode(args[1]) !== location.href) { ${change} } globalThis.selectionAfterChange = getSelection().toString(); return hash; }`,
        );
        assert.equal(await restore(verified), false);
        assert.equal(await selected(), await run("selectionAfterChange"));
        await run(`crypto.subtle.digest = realDigest; ${undo}`);
      }
    },
  );
  const story = Array.from(
    { length: 100 },
    (_, i) => "Story line " + (i + 1),
  ).join("\n");
  const passage = "Story line 61";
  const offset = story.indexOf(passage);
  const storyTarget = target(offset, offset + passage.length, story);
  const openStory = async (nested) => {
    const paragraph =
      '<p style="margin:0;white-space:pre-line;line-height:24px"></p>';
    const content = nested
      ? '<div id="scroller" style="margin:1100px 0;height:200px;overflow:auto">' +
        paragraph +
        "</div>"
      : paragraph;
    await run(`document.querySelector("article").innerHTML = ${JSON.stringify(content)};
      document.querySelector("p").textContent = ${JSON.stringify(story)};
      window.scrollTo(0,0);`);
  };
  await t.test(
    "keeps the original selection and scroll when dispatch identity is missing or stale",
    async () => {
      await openStory(false);
      await run(`{ const node = document.querySelector("p").firstChild;
        getSelection().setBaseAndExtent(node, 0, node, 12); window.scrollTo(0, 90); }`);
      const before = await run("scrollY");
      assert.ok(before > 0);
      const pinned = await dispatch();
      for (const proof of [
        null,
        {
          ...pinned,
          addressHash: createHash("sha256")
            .update(url + "?another")
            .digest("hex"),
        },
        {
          ...pinned,
          addressHash: createHash("sha256")
            .update(url + "#another")
            .digest("hex"),
        },
        { ...pinned, timeOrigin: pinned.timeOrigin - 1 },
        { ...pinned, entryId: "different-entry" },
      ]) {
        assert.equal(await restore(storyTarget, proof), false);
        assert.equal(await selected(), "Story line 1");
        assert.equal(await run("scrollY"), before);
      }
    },
  );
  const centers = () =>
    run(`(() => {
    const rect = getSelection().getRangeAt(0).getClientRects()[0];
    const line = rect.top + rect.height / 2;
    const scroller = document.getElementById("scroller");
    return { line, viewport:innerHeight / 2, nested:scroller && scroller.getBoundingClientRect().top + scroller.clientHeight / 2 };
  })()`);
  await t.test(
    "centers a distant passage within the reading viewport of a long story",
    async () => {
      await openStory(false);
      await run(
        `{ const n = document.querySelector("p").firstChild; getSelection().setBaseAndExtent(n,0,n,"Story line 1".length); }`,
      );
      assert.equal(
        await restore({ ...storyTarget, blob: "0".repeat(64) }),
        false,
      );
      assert.equal(await selected(), "Story line 1");
      assert.equal(await run("scrollY"), 0);
      assert.equal(await restore(storyTarget), true);
      assert.equal(await selected(), passage);
      const { line, viewport } = await centers();
      t.diagnostic(`Line center ${line}px in a ${viewport * 2}px viewport`);
      assert.ok(
        Math.abs(line - viewport) <= 2,
        `selected line center ${line}px; viewport center ${viewport}px`,
      );
      assert.equal(await run("scrollX"), 0);
    },
  );
  await t.test(
    "leaves a comfortably visible passage at the same reading position",
    async () => {
      await openStory(false);
      await run(`{ const r = document.createRange(), n = document.querySelector("p").firstChild;
      r.setStart(n,${offset}); r.setEnd(n,${offset + passage.length});
      scrollBy(0, r.getBoundingClientRect().top - innerHeight * 0.4); }`);
      const before = await run("scrollY");
      assert.ok(before > 0);
      assert.equal(await restore(storyTarget), true);
      assert.equal(await run("scrollY"), before);
      assert.equal(await selected(), passage);
    },
  );
  await t.test(
    "centers the passage in a nested scroller and the outer viewport",
    async () => {
      await openStory(true);
      assert.equal(await restore(storyTarget), true);
      assert.equal(await selected(), passage);
      const { line, viewport, nested } = await centers();
      t.diagnostic(
        `Nested line center ${line}px, scroller center ${nested}px, viewport center ${viewport}px`,
      );
      assert.ok(
        Math.abs(line - nested) <= 2,
        `selected line center ${line}px; scroller center ${nested}px`,
      );
      assert.ok(
        Math.abs(line - viewport) <= 2,
        `selected line center ${line}px; viewport center ${viewport}px`,
      );
    },
  );
  for (const interrupt of [
    "hidden document after scroll",
    "selection error after scroll",
  ]) {
    await t.test(
      "restores both scroll positions and prior selection on " + interrupt,
      async () => {
        await openStory(true);
        await run(`{
        const node = document.querySelector("p").firstChild;
        getSelection().setBaseAndExtent(node,0,node,12);
        document.getElementById("scroller").scrollTop = 72;
        scrollTo(0, 100);
        globalThis.offsets = () => [scrollX, scrollY, document.getElementById("scroller").scrollLeft, document.getElementById("scroller").scrollTop];
        globalThis.originalScroll = Element.prototype.scrollBy;
        globalThis.originalSelection = Selection.prototype.setBaseAndExtent;
        Element.prototype.scrollBy = function(...args) {
          originalScroll.apply(this, args);
          if (this === document.scrollingElement) {
            globalThis.movedOffsets = offsets();
            ${interrupt.startsWith("hidden") ? hideDocument : ""}
          }
        };
        ${interrupt.startsWith("selection") ? 'Selection.prototype.setBaseAndExtent = () => { throw new Error("synthetic selection error"); };' : ""}
      }`);
        try {
          const before = await run("offsets()");
          const result = await restore(storyTarget);
          const moved = await run("movedOffsets");
          assert.notEqual(moved[1], before[1]);
          assert.notEqual(moved[3], before[3]);
          assert.equal(result, false);
          assert.equal(await selected(), "Story line 1");
          assert.deepEqual(await run("offsets()"), before);
        } finally {
          await run(
            "Element.prototype.scrollBy = originalScroll; Selection.prototype.setBaseAndExtent = originalSelection; delete document.visibilityState",
          );
        }
      },
    );
  }
  await t.test(
    "shows a passage at the story end within the available scroll range",
    async () => {
      await openStory(false);
      const lastLine = "Story line 100";
      assert.equal(
        await restore(target(story.lastIndexOf(lastLine), story.length, story)),
        true,
      );
      assert.equal(await selected(), lastLine);
      assert.equal(
        await run(
          "document.scrollingElement.scrollHeight - innerHeight - scrollY",
        ),
        0,
      );
      const { line, viewport } = await centers();
      assert.ok(line > viewport && line < viewport * 2);
    },
  );
  await t.test(
    "reveals the exact range in a nested scroller and a long text node",
    async () => {
      const text = "first ".repeat(800) + "last word";
      await run(
        `document.querySelector("article").innerHTML = '<div style="height:80px;width:180px;overflow:auto;margin-top:150vh"><p></p></div>'; document.querySelector("p").textContent = ${JSON.stringify(text)}`,
      );
      assert.equal(
        await restore(target(text.lastIndexOf("last"), text.length, text)),
        true,
      );
      assert.equal(await selected(), "last word");
      const visible = await run(`(() => {
      const selected = getSelection().getRangeAt(0).getClientRects()[0];
      const box = document.querySelector("article div").getBoundingClientRect();
      return selected.top >= 0 && selected.bottom <= innerHeight && selected.top >= box.top && selected.bottom <= box.bottom;
    })()`);
      assert.equal(visible, true);
      await run(`document.body.innerHTML = ${JSON.stringify(originalMarkup)}`);
      assert.equal(await restore(verified), true);
    },
  );
  await t.test(
    "refuses removed crypto and readers without exposing markup or other output",
    async () => {
      await run("document.documentElement.dataset.openpaperReader = ''");
      assert.equal(await restore(verified), false);
      await run(
        "delete document.documentElement.dataset.openpaperReader; Object.defineProperty(crypto, 'subtle', {value: undefined})",
      );
      assert.equal(await restore(verified), false);
      assert.equal(await selected(), "again 😀");
      assert.equal(await run("document.body.innerHTML"), originalMarkup);
      assert.equal(await run("localStorage.length + sessionStorage.length"), 0);
      assert.deepEqual(messages, []);
      assert.deepEqual(requests, [url + "?variant=2"]);
    },
  );
});
