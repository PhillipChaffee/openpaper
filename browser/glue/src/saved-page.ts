/// <reference lib="dom" />
import { initializeStore } from "./web";
import { withSavedLibrary } from "./saved-page-library";
import { readSavedCopy } from "./saved-page-store";
import { showSavedPage } from "./saved-page-view";
import { mountPassageNote, type NoteAccess } from "./saved-note-dialog";

const address =
  /^(?:chrome|moz)-extension:\/\/[\w-]+\/saved-page\.html#(capture:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u;
let revision = 0;
let closeNote: (() => void) | undefined;

/** Discard private fields and invalidate previous editor operations. */
function unmountNote() {
  closeNote?.();
  closeNote = undefined;
}

/** Bind only when the optional controls are present in the saved copy.
 * @param note - On-demand access for the currently displayed passage.
 */
function bindNote(note: NoteAccess | null) {
  unmountNote();
  if (!note) return;
  closeNote = mountPassageNote(document, note);
}

/** Remove the previous article and invalidate reads even on a round trip to the same URL. */
function clearPage() {
  revision++;
  unmountNote();
  showSavedPage(document, null);
}

/** Only the latest extension navigation can display a verified copy. */
async function load() {
  const href = location.href;
  const capture = address.exec(href)?.[1];
  if (!capture) {
    clearPage();
    return;
  }
  const current = ++revision;
  const active = () => current === revision && href === location.href;
  if (current > 1) {
    unmountNote();
    showSavedPage(document, null);
    const status = document.getElementById("saved-status") as HTMLElement;
    status.textContent = "Opening saved copy…";
  }
  try {
    await initializeStore();
  } catch {
    if (active()) clearPage();
    return;
  }
  if (!active()) return;
  const copy = await withSavedLibrary((db) => readSavedCopy(db, capture));
  if (active())
    showSavedPage(document, copy?.page ?? null, {
      onRender(passage) {
        bindNote(passage && copy ? copy.note : null);
      },
    });
}

window.addEventListener("hashchange", () => void load());
window.addEventListener("pagehide", clearPage);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void load();
});
await load();
