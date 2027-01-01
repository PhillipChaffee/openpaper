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
