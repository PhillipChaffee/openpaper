import type { Binding } from "./confirmed";
import type { FavoriteControls } from "./favorite-controls";
import { folioPreferences, type FolioPreferences } from "./folio-preferences";
import { paintFavoriteButton } from "./folio-row";
import { paintLifecycle, type Article } from "./article-reader";
import type { LibraryRow } from "./article-order";

export type FolioView = {
  binding: Binding;
  active: () => boolean;
  render: () => void;
  fallback: HTMLElement;
  favorites?: FavoriteControls | undefined;
};

/** Keep the toggle callback tied to the verified row generation.
 * @param folio - Retained library controls for the selected replica.
 * @param summary - Confirmed row metadata.
 * @returns Local display preferences and its optional explicit delivery callback.
 */
export function rowPreferences(folio: FolioView, summary: Article["summary"]) {
  return folioPreferences(folio.binding, summary, (favorite) => {
    folio.favorites?.choose(
      { item: summary.id, generation: summary.generation },
      favorite,
    );
    folio.render();
  });
}

/** Reconcile an article row with checkpoint and storage updates.
 * @param current - Selected article and any open reader controls.
 * @param elements - Stable row and metadata painters.
 * @param elements.row - Stable library entry element.
 * @param elements.paint - Repaint favorite and progress labels when available.
 * @param elements.marker - Existing lifecycle marker in the row.
 * @param folio - Replica owning local preferences.
 * @returns Row callbacks retained across downloads.
 */
export function mutableRow(
  current: Article,
  elements: {
    row: HTMLElement;
    paint?: ((preferences: FolioPreferences) => void) | undefined;
    marker: HTMLElement;
  },
  folio?: FolioView,
): LibraryRow {
  const { row, paint, marker } = elements;
  return {
    row,
    get preferences() {
      return current.preferences;
    },
    get summary() {
      return current.summary;
    },
    storageChanged(key) {
      if (!current.preferences?.reload(key)) return false;
      paint?.(current.preferences);
      if (current.openFavorite)
        paintFavoriteButton(current.openFavorite, current.preferences);
      return true;
    },
    favoriteChanged(value, enrolled, ready) {
      if (!current.preferences) return;
      current.preferences.setSynchronized(value, enrolled, ready);
      paint?.(current.preferences);
      if (current.openFavorite)
        paintFavoriteButton(current.openFavorite, current.preferences);
    },
    update: (next) => {
      const replaced = current.summary.generation !== next.generation;
      const moved = current.summary.lifecycle !== next.lifecycle;
      if (folio && replaced) {
        current.leave?.();
        current.preferences = rowPreferences(folio, next);
      }
      current.summary = next;
      paintLifecycle(marker, next.lifecycle);
      if ((replaced || moved) && current.preferences)
        paint?.(current.preferences);
      if (current.openLifecycle)
        paintLifecycle(current.openLifecycle, next.lifecycle);
    },
  };
}
