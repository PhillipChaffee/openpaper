import { refOf, rowKey, type FavoriteRow } from "./favorite-local";

/** Track the row identities and generations checked by one selected Favorites reader.
 * @returns Update count readiness after a confirmed read, invalidation, or repeat presentation.
 */
export function favoriteCountReadiness() {
  let checked = new WeakMap<FavoriteRow, string>();
  return (rows: FavoriteRow[], confirmed?: boolean) => {
    if (confirmed !== undefined) checked = new WeakMap();
    for (const row of rows) {
      if (!row.preferences) continue;
      const key = rowKey(refOf(row.summary));
      if (confirmed) checked.set(row, key);
      row.preferences.favoriteCountKnown = checked.get(row) === key;
    }
  };
}
