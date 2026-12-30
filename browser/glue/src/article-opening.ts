import type { ArticleSummary } from "./resources";
import { positionPrompt, type PositionReader } from "./reading-position-prompt";

export type ArticleSource = {
  summary: ArticleSummary;
  positions?: PositionReader | undefined;
  read: () => Promise<
    | {
        text: string;
        key: string | undefined;
        digest: string | undefined;
        generation: number | undefined;
        portable: string | undefined;
        wordEnds: Uint32Array;
      }
    | undefined
  >;
};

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
 * @param panel - Retained article panel containing the progress readouts.
 * @param article - Selected row, which may have changed during the body read.
 * @param opening - Summary pinned before the read and its verified result.
 * @param opening.summary - Item metadata as it appeared when opened.
 * @param opening.result - Verified immutable body from one checkpoint.
 * @param opening.before - Body after both progress readouts and before secondary tools.
 * @returns Optional connector for the exact immutable content generation.
 */
async function positionConnection(
  panel: HTMLElement,
  article: ArticleSource,
  opening: {
    summary: ArticleSummary;
    result: NonNullable<Awaited<ReturnType<ArticleSource["read"]>>>;
    before: HTMLElement;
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
    return {};
  const positions = article.positions;
  const reference = { item, generation, digest };
  const length = scalarLength(opening.result.text);
  if (!length) return {};
  const prepared = await positions
    .prepare?.({ ...reference, length })
    .catch(() => undefined);
  if (article.summary.generation !== generation) return {};
  return {
    connect: positionPrompt(
      {
        append: (...nodes) => {
          for (const node of nodes) panel.insertBefore(node, opening.before);
        },
      },
      reference,
      prepared ? { connect: prepared } : positions,
    ),
  };
}

/** Prepare the verified article and its optional local position snapshot together.
 * @param panel - Retained article panel.
 * @param article - Selected article and its independently scoped read.
 * @param opening - Exact article summary and eventual text viewport.
 * @param opening.summary - Summary pinned before the read.
 * @param opening.before - Viewport that follows the inline progress choices.
 * @returns Verified body and its position connection when the text is available.
 */
export async function prepareOpening(
  panel: HTMLElement,
  article: ArticleSource,
  opening: { summary: ArticleSummary; before: HTMLElement },
) {
  const result = await article.read().catch(() => undefined);
  if (!result) return { result, connection: {} };
  const connection = await positionConnection(panel, article, {
    ...opening,
    result,
  });
  return { result, connection };
}
