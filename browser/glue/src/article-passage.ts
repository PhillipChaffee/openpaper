import type { LibraryRow } from "./article-order";
import { prepareOpening } from "./article-opening";
import { mountArticle, type Article } from "./article-reader";
import { confirmedScope, type Binding } from "./confirmed";
import { listResourceSnapshot } from "./resources";
import type { HighlightRef } from "./article-highlight-store";

type Surface = {
  panel: HTMLElement;
  list: HTMLElement;
  displayed: Map<string, LibraryRow>;
};
type Attempt = Parameters<NonNullable<LibraryRow["openPassage"]>>[0];
const unavailable = "Saved passage unavailable";

/** Require the exact non-trash article and highlight in one final local snapshot.
 * @param source - Database and selected replica that supplied the body.
 * @param selection - Pinned reference, ID and current article controls.
 * @param body - The exact verified plaintext that will be shown.
 * @returns Saved scalar start or undefined when either record is unavailable.
 */
async function savedStart(source: Source, selection: Selection, body: string) {
  const { db, binding } = source;
  const { article, ref, id, guard } = selection;
  const highlights = article.highlights?.open(ref, body, guard);
  if (!highlights) return undefined;
  const tx = db.transaction(["rows", "revisions"]);
  const [snapshot, rows] = await Promise.all([
    listResourceSnapshot(db, binding, tx),
    highlights.read(tx),
  ]);
  guard();
  const summary = snapshot.summaries.find((item) => item.id === ref.item);
  if (
    summary?.generation !== ref.generation ||
    summary.lifecycle !== article.summary.lifecycle
  )
    return undefined;
  return rows.find((row) => row.id === id)?.start;
}

type Source = { db: IDBDatabase; binding: Binding };
type Selection = {
  article: Article;
  ref: HighlightRef;
  id: string;
  guard: () => void;
};

/** Prepare local reading tools before the last atomic check and keep the list mounted on failure.
 * @param source - Database and selected replica that supplied the body.
 * @param selection - Pinned target and ownership checks for this request.
 * @returns Ready-to-display body and its verified scalar start.
 */
async function resolvePassage(source: Source, selection: Selection) {
  const { article, ref, guard } = selection;
  guard();
  const opening = await prepareOpening(article, (body) => {
    guard();
    if (
      body.generation !== ref.generation ||
      !body.digest ||
      body.digest !== ref.digest
    )
      throw Error(unavailable);
  });
  guard();
  if (!opening) return undefined;
  const initial = await savedStart(source, selection, opening.result.text);
  return initial === undefined ? undefined : { initial, opening };
}

/** Retire pending jumps on another open or library reload, even if Back restores the same list.
 * @param surface - Mounted library and its stable article rows.
 * @param source - Confirmed local replica and its authoritative store.
 * @returns Shared invalidation and row-specific passage opening.
 */
export function passageLibrary(surface: Surface, source: Source) {
  const { panel, list, displayed } = surface;
  const scope = JSON.stringify(confirmedScope(source.binding));
  let revision = 0;
  const invalidate = () => {
    revision++;
  };
  const open =
    (article: Article, entry: LibraryRow) => async (request: Attempt) => {
      const { id, current, restoreFocus } = request;
      let prepared;
      try {
        const { item, generation, digest } = request.ref;
        const ref = { item, generation, digest };
        const summary = article.summary;
        const attempt = ++revision;
        const guard = () => {
          if (
            !id ||
            revision !== attempt ||
            !current() ||
            !article.active?.() ||
            !article.highlights?.current() ||
            scope !== JSON.stringify(confirmedScope(source.binding)) ||
            article.summary !== summary ||
            summary.id !== item ||
            summary.generation !== generation ||
            summary.lifecycle === "Trashed" ||
            displayed.get(item) !== entry ||
            !panel.contains(list) ||
            !list.contains(entry.row)
          )
            throw Error(unavailable);
        };
        prepared = await resolvePassage(source, { article, ref, id, guard });
        guard();
      } catch {
        return false;
      }
      if (!prepared) return false;
      const { initial, opening } = prepared;
      mountArticle(surface, article, { initial, restoreFocus })(opening);
      return true;
    };
  return { open, invalidate };
}
