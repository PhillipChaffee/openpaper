import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { URL } from "node:url";

export async function noteFixturePage() {
  const template = await readFile(
    new URL("../extension/saved-page.html", import.meta.url),
    "utf8",
  );
  return (
    "<!doctype html><title>Saved copy fixture</title>" +
    template.slice(template.indexOf("<body>"))
  );
}

export async function mountNoteProbe(page) {
  await page.evaluate(async () => {
    const { mountPassageNote } = await import(
      globalThis.location.origin + "/saved-note-dialog.js"
    );
    mountPassageNote(globalThis.document, (action, current) => {
      globalThis.lastNoteReply = globalThis.noteAccess(action, current);
      return globalThis.lastNoteReply;
    });
  });
}

// Observe the native transaction at creation or immediately after the revision
// put. The transaction runs normally, including its guard and commit.
export function observeWrite(page, { boundary, leave }) {
  return page.evaluate(
    ({ boundary, leave }) => {
      const control = (suffix) =>
        globalThis.document.getElementById("saved-note" + suffix);
      const dialog = control("-dialog");
      const cancel = control("-cancel");
      const observe = () => {
        if (leave) {
          globalThis.history.replaceState(null, "", "#next-passage");
        } else {
          cancel.click();
          dialog.requestClose();
        }
        globalThis.atNoteBoundary = {
          open: dialog.open,
          status: control("-status").textContent,
          draft: control("-draft").value,
          label: cancel.textContent,
          disabled: cancel.disabled,
        };
      };
      globalThis.atNoteBoundary = null;
      if (boundary === "before guard") {
        const db = globalThis.IDBDatabase.prototype;
        const transaction = db.transaction;
        db.transaction = function (...args) {
          const tx = transaction.apply(this, args);
          if (tx.mode === "readwrite") {
            db.transaction = transaction;
            observe();
          }
          return tx;
        };
      } else {
        const store = globalThis.IDBObjectStore.prototype;
        const put = store.put;
        store.put = function (value, key) {
          const request = put.call(this, value, key);
          if (this.name === "revisions" && key[0] === "saved-passage-note") {
            store.put = put;
            observe();
          }
          return request;
        };
      }
    },
    { boundary, leave },
  );
}

export async function exerciseRepeatedEscape(editor, op) {
  await mountNoteProbe(editor);
  await editor.locator("#saved-note").click();
  const draft = editor.locator("#saved-note-draft");
  const text = "Draft during " + op;
  await draft.fill(text);
  const done = editor.getByRole("button", { name: "Done", exact: true });
  const save = editor.locator("#saved-note-save");
  if (op === "remove") {
    await save.click();
    await done.waitFor();
    await editor.locator("#saved-note-remove").click();
  }
  await editor.evaluate(() => {
    const dialog = globalThis.document.querySelector("dialog");
    globalThis.document.addEventListener("keyup", (event) => {
      if (event.key === "Escape") {
        globalThis.requestAnimationFrame(() =>
          globalThis.requestAnimationFrame(() => {
            globalThis.console.debug("after Escape: " + dialog.open);
          }),
        );
      }
    });
    const access = globalThis.noteAccess;
    globalThis.noteAccess = async (action, current) => {
      globalThis.noteAccess = access;
      await new Promise((resolve) => {
        globalThis.resumeNoteWrite = resolve;
      });
      return access(action, current);
    };
  });
  await (op === "save" ? save : editor.locator("#saved-note-confirm")).click();
  const dialog = editor.locator("#saved-note-dialog");
  // Reading the page between presses can grant fresh browser activation.
  // Observe completed paints through the console without injecting script.
  const observations = [];
  for (let press = 0; press < 2; press++) {
    const painted = editor.waitForEvent("console", (message) =>
      message.text().startsWith("after Escape: "),
    );
    await editor.keyboard.press("Escape");
    observations.push((await painted).text());
  }
  assert.deepEqual(observations, ["after Escape: true", "after Escape: true"]);
  assert.equal(await draft.inputValue(), text);
  assert.equal(
    await editor.locator("#saved-note-status").textContent(),
    op === "save" ? "Saving note…" : "Removing note…",
  );
  await editor.evaluate(() => globalThis.resumeNoteWrite());
  await done.waitFor();
  assert.equal(await draft.inputValue(), op === "save" ? text : "");
  await editor.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
}
