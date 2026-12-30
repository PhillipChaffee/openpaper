import type { Binding } from "./confirmed";
import type { FavoriteRef } from "./favorite-store";
import { folioPreferences, type FolioPreferences } from "./folio-preferences";
import { listResourceSummaries, type ArticleSummary } from "./resources";
import type { SessionIdentity } from "./session";

export type Controls = {
  checkbox: HTMLInputElement;
  status: HTMLOutputElement;
};
export type Selection = {
  binding: Binding;
  identity: SessionIdentity;
  current: () => boolean;
  verified: boolean;
};

export type FavoriteRow = {
  summary: ArticleSummary;
  preferences?: FolioPreferences | undefined;
  favoriteChanged?: (
    value: boolean | null,
    enrolled: boolean,
    ready?: boolean,
  ) => void;
};

/** Name an exact confirmed content generation for the Favorites store.
 * @param summary - Verified item metadata from the selected checkpoint.
 * @param summary.id - Confirmed item identity.
 * @param summary.generation - Current content generation.
 * @returns Store reference independent of local preferences.
 */
export function refOf({ id, generation }: ArticleSummary) {
  return { item: id, generation };
}

/** Match a pending local edit to its confirmed row without reading unrelated keys.
 * @param ref - Selected item and content generation.
 * @returns Stable comparison key.
 */
export function rowKey(ref: FavoriteRef) {
  return JSON.stringify([ref.item, ref.generation]);
}

/** Read existing local stars using only confirmed summaries, including archive.
 * @param db - Authoritative browser database.
 * @param binding - Independently selected replica.
 * @param rows - Loaded local preferences, including in-memory choices.
 * @returns Exact confirmed generations already starred on this device.
 */
export async function starredFavorites(
  db: IDBDatabase,
  binding: Binding,
  rows: FavoriteRow[],
) {
  const confirmed = await listResourceSummaries(db, binding);
  const live = new Map(
    rows.map((row) => [rowKey(refOf(row.summary)), row.preferences]),
  );
  return confirmed
    .filter(
      (summary) =>
        (live.get(rowKey(refOf(summary))) ?? folioPreferences(binding, summary))
          .favorite,
    )
    .map(refOf);
}
