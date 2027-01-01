import {
  article_highlight_export,
  type HighlightSearch,
} from "../../../target/browser-store/openpaper_browser";
import type { Binding } from "./confirmed";
import {
  checkText,
  collision,
  commitArticle,
  encode,
  invalid,
  load,
  pinArticle,
  show,
  type ArticleInputs,
  type Highlight,
  type HighlightRef,
} from "./article-highlight-checkpoint";

export {
  validHighlightText,
  type Highlight,
  type HighlightRef,
} from "./article-highlight-checkpoint";
export {
  articleAnnotationStore,
  AnnotationCheckpointChanged,
} from "./article-annotation-store";
export type NoteFormat = "text" | "markdown" | "html" | "json";
export type HighlightAction =
  | { op: "add"; id: string; start: number; end: number; note: string }
  | { op: "edit"; original: Highlight; note: string }
  | { op: "remove"; original: Highlight };

const attempts = 4;

/** A removed note can return from the server with the same ID and local revision.
 * @param original - Saved row reviewed before editing or confirming removal.
 * @param current - Checked row in the latest local image, if still present.
 * @returns Whether the entire saved passage and note still match.
 */
export function sameHighlight(
  original: Highlight,
  current: Highlight | undefined,
) {
  return (
    current?.id === original.id &&
    current.revision === original.revision &&
    current.start === original.start &&
    current.end === original.end &&
    current.quote === original.quote &&
    current.note === original.note
  );
}

/** Separate the local precondition from the unchanged Wasm action before awaiting storage.
 * @param action - Reader mutation, including the reviewed row for edits and removals.
 * @returns Pinned comparison and reducer inputs for every transaction attempt.
 */
function pinMutation(action: HighlightAction) {
  const encoded = encode(action);
  const pinned = JSON.parse(encoded) as { op: unknown; original?: Highlight };
  const { op } = pinned;
  if (op === "show" || op === "enable" || op === "pause") throw Error(invalid);
  if (op !== "edit" && op !== "remove") return { encoded };
  const { original, ...mutation } = pinned;
  if (!original || "id" in mutation || "revision" in mutation)
    throw Error(invalid);
  const { id, revision } = original;
  return { original, encoded: JSON.stringify({ ...mutation, id, revision }) };
}

/** Scan one image using the same storage namespace and decoding checks as edits.
 * @param args - Database, replica, article reference, text, and compiled Wasm query.
 * @returns Validated highlights matching the query in the article's source order.
 */
export async function searchStoredHighlights(
  ...args: [
    db: IDBDatabase,
    binding: Binding,
    ref: HighlightRef,
    text: string,
    search: HighlightSearch,
  ]
) {
  const [db, binding, ref, text, search] = args;
  const scope = pinArticle(db, binding, ref, text, () => {});
  const saved = await load(scope, false);
  return JSON.parse(
    search.select(scope.bindingJson, scope.referenceJson, text, saved.image),
  ) as Highlight[];
}

/** Open the local highlights for one verified plaintext and replica.
 * @param args - Database, complete replica, verified article reference and text, and a live-view fence.
 * @returns Checked reads and guarded, revision-bound atomic mutations.
 */
export function articleHighlightStore(...args: ArticleInputs) {
  const scope = pinArticle(...args);
  const { guard, transition, bindingJson, referenceJson, text } = scope;
  return {
    read: async (transaction?: IDBTransaction) => {
      const saved = await load(scope, false, transaction);
      guard();
      return transition(saved, show).highlights;
    },
    exportNotes: async (title: string, format: NoteFormat): Promise<string> => {
      checkText(title);
      checkText(format);
      const saved = await load(scope, false);
      guard();
      return article_highlight_export(
        bindingJson,
        referenceJson,
        text,
        saved.image,
        title,
        format,
      );
    },
    change: async (action: HighlightAction) => {
      const { encoded, original } = pinMutation(action);
      for (let attempt = 0; attempt < attempts; attempt++) {
        const saved = await load(scope, true);
        guard();
        if (
          original &&
          !transition(saved, show).highlights.some((row) =>
            sameHighlight(original, row),
          )
        )
          throw Error(collision);
        const result = transition(saved, encoded);
        const revision = await commitArticle(scope, saved, result);
        guard();
        if (revision !== null) return result.highlights;
      }
      throw Error(collision);
    },
  };
}
