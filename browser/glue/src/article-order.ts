import { titleOrder, type ArticleSummary } from "./resources";

import type { HighlightRef } from "./article-highlight-store";
import type { FolioPreferences } from "./folio-preferences";

export type LibraryRow = {
  row: HTMLElement;
  /** Resolve false without replacing the results if this exact local passage is unavailable. */
  openPassage?: (request: {
    ref: HighlightRef;
    id: string;
    current: () => boolean;
    restoreFocus: () => void;
  }) => Promise<boolean>;
  summary: ArticleSummary;
  storageChanged?: (key: string | null) => boolean;
  favoriteChanged?: (
    value: boolean | null,
    enrolled: boolean,
    ready?: boolean,
  ) => void;
  preferences?: FolioPreferences | undefined;
  update: (summary: ArticleSummary) => void;
};

/**
 * Move existing elements as needed and preserve focus on any moved control.
 * @param rows - Original list element.
 * @param entries - Rows and titles in feed order.
 * @param order - Selected display order.
 */
export function orderRows(
  rows: HTMLElement,
  entries: LibraryRow[],
  order: string,
) {
  let ordered = entries.map(({ row }) => row);
  if (order === "recent") ordered.reverse();
  if (order === "title") {
    const indices = titleOrder(entries.map(({ summary }) => summary.title));
    ordered = Array.from(indices, (index) => ordered[index]).filter(
      (row) => row !== undefined,
    );
  }
  const focused = document.activeElement;
  if (ordered.every((row, index) => rows.children[index] === row)) return;
  rows.replaceChildren(...ordered);
  if (focused && focused instanceof HTMLElement && rows.contains(focused))
    focused.focus();
}
