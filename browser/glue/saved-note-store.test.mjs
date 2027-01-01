import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { env } from "node:process";
import { test } from "node:test";
import { pathToFileURL, URL } from "node:url";
import { chromium } from "playwright";
import { packageModules } from "./package-modules.mjs";

test("two independent saved-copy tabs edit a long original passage in native IndexedDB", async (t) => {
  const folder = await mkdtemp(
    new URL("../../target/saved-note-proof-", import.meta.url),
  );
  t.after(() => rm(folder, { recursive: true, force: true }));
  const output = pathToFileURL(folder + "/");
  const files = await packageModules(output, [
    "saved-page-store",
    "storage",
    "extension-capture",
  ]);
  for (const file of ["openpaper_browser.js", "openpaper_browser_bg.wasm"]) {
    await cp(
      new URL("../../target/browser-store/" + file, import.meta.url),
      new URL(file, output),
    );
    files.push(file);
  }
  const browser = await chromium.launch({
    executablePath: env.OPENPAPER_CHROMIUM,
    args: [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const origin = "http://127.0.0.1";
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/copy")
      return route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Saved copy fixture</title>",
      });
    const file = url.pathname.slice(1);
    if (!files.includes(file)) return route.abort();
    return route.fulfill({
      contentType: file.endsWith(".wasm")
        ? "application/wasm"
        : "text/javascript",
      body: await readFile(new URL(file, output)),
    });
  });
  const open = async () => {
    const page = await context.newPage();
    await page.goto(origin + "/copy");
    await page.evaluate(async () => {
      await (
        await import(globalThis.location.origin + "/openpaper_browser.js")
      ).default();
    });
    return page;
  };
  const [left, right] = await Promise.all([open(), open()]);
  const capture = await left.evaluate(async () => {
    const { openStore, commitRows } = await import(
      globalThis.location.origin + "/storage.js"
    );
    const { stagePage, resumePages } = await import(
      globalThis.location.origin + "/extension-capture.js"
    );
    const db = await openStore("openpaper-extension", () => {});
    try {
      const library = "library:11111111-1111-4111-8111-111111111111";
      await commitRows(db, ["extension-configuration"], {
        expected: 0,
        rows: [["library", library]],
      });
      const lead = "x".repeat(700000);
      const capture = await stagePage(db, library, {
        url: "http://127.0.0.1/story",
        text: lead + "🍊!",
        selections: [
          {
            quote: "🍊",
            range: [String(lead.length), String(lead.length + 1)],
          },
        ],
      });
      await resumePages(db);
      return capture;
    } finally {
      db.close();
    }
  });
  const bind = (page) =>
    page.evaluate(async (capture) => {
      const { openStore } = await import(
        globalThis.location.origin + "/storage.js"
      );
      const { readSavedCopy } = await import(
        globalThis.location.origin + "/saved-page-store.js"
      );
      const db = await openStore("openpaper-extension", () => {});
      try {
        const { page, note } = await readSavedCopy(db, capture);
        globalThis.noteAccess = note;
        return [
          page.text.slice(page.selection.start, page.selection.end),
          page.parts.index,
        ];
      } finally {
        db.close();
      }
    }, capture);
  assert.deepEqual(await Promise.all([bind(left), bind(right)]), [
    ["🍊", 1],
    ["🍊", 1],
  ]);
  const call = (page, action) =>
    page.evaluate(
      (action) => globalThis.noteAccess(action, () => true),
      action,
    );
  const show = { op: "show" };
  const note = "  <i>🍊</i>\n literal  ";
  const save = (revision) => ({ op: "save", revision, note });
  const ok = (revision, note) => ({ ok: true, revision, note });
  const stale = { ok: false, reason: "stale" };
  assert.deepEqual(await call(left, show), ok(0, null));
  const replies = await Promise.all([
    call(left, save(0)),
    call(right, save(0)),
  ]);
  assert.deepEqual(
    replies.find((reply) => reply.ok),
    ok(1, note),
  );
  assert.deepEqual(
    replies.find((reply) => !reply.ok),
    stale,
  );
  assert.deepEqual(
    await call(right, { op: "remove", revision: 1 }),
    ok(2, null),
  );
  assert.deepEqual(await call(left, save(1)), stale);
  const reopened = await open();
  await bind(reopened);
  assert.deepEqual(await call(reopened, show), ok(2, null));
  assert.deepEqual(await call(reopened, save(2)), ok(3, note));
  assert.deepEqual(await call(left, { op: "remove", revision: 1 }), stale);
  assert.deepEqual(await call(right, show), ok(3, note));

  await t.test(
    "a competing connection switches libraries just before the note write",
    async () => {
      const observed = await left.evaluate(async (capture) => {
        const { openStore, readCheckpoint } = await import(
          globalThis.location.origin + "/storage.js"
        );
        const competing = await openStore("openpaper-extension", () => {});
        const original = globalThis.IDBDatabase.prototype.transaction;
        const config = ["extension-configuration"];
        const scope = [
          "saved-passage-note",
          "library:11111111-1111-4111-8111-111111111111",
          capture,
        ];
        const before = await readCheckpoint(competing, scope, ["image"]);
        try {
          globalThis.IDBDatabase.prototype.transaction = function (...args) {
            if (args[1] === "readwrite") {
              globalThis.IDBDatabase.prototype.transaction = original;
              const change = competing.transaction(
                ["rows", "revisions"],
                "readwrite",
              );
              change
                .objectStore("rows")
                .put("library:22222222-2222-4222-8222-222222222222", [
                  ...config,
                  "library",
                ]);
              change.objectStore("revisions").put(2, config);
            }
            return original.apply(this, args);
          };
          const reply = await globalThis.noteAccess(
            { op: "remove", revision: 3 },
            () => true,
          );
          const after = await readCheckpoint(competing, scope, ["image"]);
          return {
            reply,
            revision: after.generation,
            originalImage: before.values[0] === after.values[0],
          };
        } finally {
          globalThis.IDBDatabase.prototype.transaction = original;
          competing.close();
        }
      }, capture);
      assert.deepEqual(observed, {
        reply: { ok: false, reason: "unavailable" },
        revision: 3,
        originalImage: true,
      });
    },
  );
});
