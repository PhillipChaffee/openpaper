import type { ReadingNavigation } from "./reading-position";

export type Passage = { start: number; end: number; quote: string };
export type SummaryRow = { passage: Passage; range: Range };
export type SavePassage = (
  passage: Passage,
  action: "highlight" | "note",
) => Promise<string>;
const pairSize = 2;

/** Bind worker-validated scalar pairs to literal ranges in the same article.
 * @param navigation - Original revision and its scalar geometry.
 * @param body - The live reading viewport containing every range.
 * @param pairs - Validated, ranked half-open spans.
 * @returns The overview followed by distinct supporting sentences.
 */
export function summaryPassages(
  navigation: Pick<ReadingNavigation, "text" | "span">,
  body: HTMLElement,
  pairs: Uint32Array,
): SummaryRow[] {
  const scalars = Array.from(navigation.text);
  const rows: SummaryRow[] = [];
  for (let index = 0; index < pairs.length; index += pairSize) {
    const start = pairs[index];
    const end = pairs[index + 1];
    if (start === undefined || end === undefined)
      throw Error("Incomplete sentence");
    const range = navigation.span(start, end);
    const quote = range.toString();
    if (
      !body.contains(range.commonAncestorContainer) ||
      !quote ||
      scalars.slice(start, end).join("") !== quote
    )
      throw Error("Sentence no longer available");
    if (!rows.some((row) => row.passage.quote === quote))
      rows.push({ passage: { start, end, quote }, range });
  }
  return rows;
}
