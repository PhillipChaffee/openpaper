import type { LibraryRow } from "./article-order";

/** Repaint matching generations when another tab changes shared browser storage.
 * @param panel - Account-scoped reader root.
 * @param rows - Stable confirmed rows for this replica.
 * @param render - Reapply the active shelf and progress predicates.
 */
export function observePreferences(
  panel: HTMLElement,
  rows: Map<string, LibraryRow>,
  render: () => void,
) {
  const changed = (event: StorageEvent) => {
    if (!panel.isConnected || event.storageArea !== localStorage) return;
    let repaint = false;
    for (const entry of rows.values())
      if (entry.storageChanged?.(event.key)) repaint = true;
    if (repaint) render();
  };
  window.addEventListener("storage", changed);
  const observer = new MutationObserver(() => {
    if (panel.isConnected) return;
    observer.disconnect();
    window.removeEventListener("storage", changed);
  });
  observer.observe(document.body, { childList: true, subtree: true });
}
