import type { LibraryRow } from "./article-order";

type CountedShelf = "inbox" | "favorites" | "archive" | "trash";

/** Add a visual total without changing the button's responsive name.
 * @param button - Existing shelf or compact Trash action.
 * @returns Painter for the latest downloaded total.
 */
function shelfTotal(button: HTMLButtonElement) {
  const badge = document.createElement("span");
  badge.className = "folio-shelf-total";
  badge.setAttribute("aria-hidden", "true");
  button.append(badge);
  return (count: number | undefined) => {
    const number = count === undefined ? "" : String(count);
    if (badge.textContent === number) return;
    badge.textContent = number;
    if (count === undefined) {
      badge.removeAttribute("title");
      button.removeAttribute("aria-description");
      return;
    }
    const description =
      number + (count === 1 ? " downloaded article" : " downloaded articles");
    badge.title = description;
    button.setAttribute("aria-description", description);
  };
}

/** Paint downloaded shelf membership from the selected library's complete row map.
 * @param buttons - Persistent navigation actions for the selected library.
 * @param shortcut - Compact Trash button shown from Archive and Trash.
 * @returns Repaint callback for verified snapshots and favorite changes.
 */
export function shelfTotals(
  buttons: Record<CountedShelf, HTMLButtonElement>,
  shortcut: HTMLButtonElement,
) {
  const inbox = shelfTotal(buttons.inbox);
  const archive = shelfTotal(buttons.archive);
  const trash = shelfTotal(buttons.trash);
  const compactTrash = shelfTotal(shortcut);
  const favorites = shelfTotal(buttons.favorites);
  return (entries: Iterable<LibraryRow>) => {
    const counts = { Inbox: 0, Archived: 0, Trashed: 0, favorites: 0 };
    let favoritesKnown = true;
    for (const { summary, preferences } of entries) {
      counts[summary.lifecycle]++;
      if (summary.lifecycle === "Trashed") continue;
      if (preferences?.favoriteCountKnown === false) favoritesKnown = false;
      if (preferences?.favorite) counts.favorites++;
    }
    inbox(counts.Inbox);
    archive(counts.Archived);
    trash(counts.Trashed);
    compactTrash(counts.Trashed);
    favorites(favoritesKnown ? counts.favorites : undefined);
  };
}
