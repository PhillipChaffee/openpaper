import { readResources, type ArticleSummary } from "./resources";
import type { Binding } from "./confirmed";
import { positionIdentity } from "./reading-position";
import { positionPrompt, type PositionReader } from "./reading-position-prompt";

export type ArticleSource = {
  summary: ArticleSummary;
  positions?: PositionReader | undefined;
  read: () => ReturnType<typeof loadArticle>;
};

/** Read the selected immutable body using the same verified replica scope.
 * @param db - Local reader database.
 * @param binding - Selected replica.
 * @param id - Confirmed article identity.
 * @returns Confirmed body and its reading state, if available offline.
 */
export async function loadArticle(
  db: IDBDatabase,
  binding: Binding,
  id: string,
) {
  const result = await readResources(db, binding, id);
  if (result.text === undefined) return undefined;
  const { text, portable, wordEnds } = result;
  const identity = await positionIdentity(binding, id, text);
  return {
    text,
    key: identity?.key,
    digest: identity?.digest,
    generation: result.articleGeneration,
    portable,
    wordEnds: wordEnds ?? new Uint32Array(),
  };
}

type Body = NonNullable<Awaited<ReturnType<typeof loadArticle>>>;

/** Count Unicode scalars without constructing another copy of the article.
 * @param text - Exact verified plaintext.
 * @returns Coordinate length matching the reading geometry.
 */
function scalarLength(text: string) {
  let length = text.length;
  for (const scalar of text) {
    if (scalar.length > 1) --length;
  }
  return length;
}

/** Bind a subscriber only if the body and the currently opened row agree.
 * @param article - Selected row, which may have changed during the body read.
 * @param opening - Summary pinned before the read and its verified result.
 * @param opening.summary - Item metadata as it appeared when opened.
 * @param opening.result - Verified immutable body from one checkpoint.
 * @returns Optional connector for the exact immutable content generation.
 */
async function positionConnection(
  article: ArticleSource,
  opening: {
    summary: ArticleSummary;
    result: Body;
  },
) {
  const { id: item, generation } = opening.summary;
  const { digest } = opening.result;
  if (
    !article.positions ||
    !digest ||
    opening.result.generation !== generation ||
    article.summary.generation !== generation
  )
    return undefined;
  const positions = article.positions;
  const reference = { item, generation, digest };
  const length = scalarLength(opening.result.text);
  if (!length) return undefined;
  const prepared = await positions
    .prepare?.({ ...reference, length })
    .catch(() => undefined);
  if (article.summary.generation !== generation) return undefined;
  return (panel: HTMLElement, before: HTMLElement) =>
    positionPrompt(
      {
        append: (...nodes) => {
          for (const node of nodes) panel.insertBefore(node, before);
        },
      },
      reference,
      prepared ? { connect: prepared } : positions,
    );
}

/** Prepare one verified body and its optional local position without attaching controls.
 * @param article - Selected article and its independently scoped read.
 * @param check - Optional validation before preparing the position subscriber.
 * @returns Body and deferred position connector, or undefined when unavailable.
 */
export async function prepareOpening(
  article: ArticleSource,
  check?: (body: Body) => void,
) {
  const summary = article.summary;
  const result = await article.read().catch(() => undefined);
  if (!result) return undefined;
  check?.(result);
  const connection = await positionConnection(article, { summary, result });
  return { summary, result, connection };
}
