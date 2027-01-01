/// <reference lib="dom" />
import { initializeStore } from "./web";
import { withSavedLibrary } from "./saved-page-library";
import { readSavedPage } from "./saved-page-store";
import { showSavedPage } from "./saved-page-view";

const address =
  /^(?:chrome|moz)-extension:\/\/[\w-]+\/saved-page\.html#(capture:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u;
let revision = 0;

/** Remove the previous article and invalidate reads even on a round trip to the same URL. */
function clearPage() {
  revision++;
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
  if (current > 1) {
    showSavedPage(document, null);
    const status = document.getElementById("saved-status") as HTMLElement;
    status.textContent = "Opening saved copy…";
  }
  const page = await withSavedLibrary((db) => readSavedPage(db, capture));
  if (current === revision && href === location.href)
    showSavedPage(document, page);
}

try {
  await initializeStore();
  window.addEventListener("hashchange", () => void load());
  window.addEventListener("pagehide", clearPage);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void load();
  });
  await load();
} catch {
  clearPage();
}
