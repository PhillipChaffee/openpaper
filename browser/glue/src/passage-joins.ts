import { SourceDigest } from "../../../target/browser-store/openpaper_browser";
import type { Wire } from "./generated/wire";

const codesKey = "passage-joins";
const digestKey = "passage-joins-digest";
export const passageLayoutKeys = [codesKey, digestKey] as const;

const maxJoins = 4096;

/** Accept within-node evidence or one collector code per interior line feed.
 * @param joins - Untrusted local value.
 * @param quote - Selected text in the frozen projection.
 * @returns Whether the codes are supported.
 */
function validJoins(joins: unknown, quote: string | null): joins is string {
  return (
    typeof joins === "string" &&
    joins.length <= maxJoins &&
    !/[^tsp]/u.test(joins) &&
    quote !== null &&
    (joins === "" ||
      (!quote.startsWith("\n") &&
        !quote.endsWith("\n") &&
        joins.length === quote.split("\n").length - 1))
  );
}

/** Hash the fixed-length Begin digest followed by the local join codes.
 * @param hash - Begin digest.
 * @param joins - Bounded local codes.
 * @returns Lowercase SHA-256 digest.
 */
function digest(hash: string, joins: string) {
  const source = new SourceDigest();
  source.update(new TextEncoder().encode(hash + joins));
  return source.finish();
}

/** Bind local join evidence to the frozen Begin after checking the projected scalar range.
 * @param hash - Fixed-length Begin digest.
 * @param source - Frozen source text, recorded scalar ranges and local join codes.
 * @param source.text - Frozen visible text.
 * @param source.selections - V1 scalar ranges and selected text.
 * @param source.joins - Optional collector codes.
 * @returns Separate codes and checksum rows when the single selected quote matches its source.
 */
export function stageJoins(
  hash: string,
  source: {
    text: string | undefined;
    selections: Wire["CaptureEnvelopeV1"]["selections"];
    joins: unknown;
  },
) {
  const { text, selections, joins } = source;
  const selection = selections[0];
  if (text === undefined || selections.length !== 1 || !selection)
    return undefined;
  const { quote, range } = selection;
  const start = Number(range[0]);
  if (
    !/[^\p{White_Space}]/u.test(quote) ||
    !validJoins(joins, quote) ||
    Number(range[1]) - start !== Array.from(quote).length
  )
    return undefined;
  let scalar = 0;
  let offset = 0;
  for (const ch of text) {
    if (scalar === start) break;
    scalar++;
    offset += ch.length;
  }
  if (!text.startsWith(quote, offset)) return undefined;
  return [
    [codesKey, joins],
    [digestKey, digest(hash, joins)],
  ] as const;
}

/** Validate local-only spacing evidence against the reader's independently verified Begin hash.
 * @param rows - Codes and original digest from one strict outbox snapshot.
 * @param hash - Frozen Begin digest.
 * @param quote - Selected text from the verified Begin.
 * @returns Codes for a matching pair, undefined if both were absent, or null for damaged evidence.
 */
export function readJoins(
  rows: readonly unknown[],
  hash: string,
  quote: string | null,
) {
  const [joins, original] = rows;
  if (joins === undefined && original === undefined) return undefined;
  return validJoins(joins, quote) && original === digest(hash, joins)
    ? joins
    : null;
}

/** Check whether the recorded projection has enough layout evidence for a source action.
 * @param quote - Original nonblank quote, or null.
 * @param joins - Verified codes, legacy absence or a damaged layout.
 * @returns Whether to offer source selection in the receipt.
 */
export function canRestorePassage(
  quote: string | null,
  joins: ReturnType<typeof readJoins>,
) {
  return Boolean(
    quote && joins !== null && (!quote.includes("\n") || joins !== undefined),
  );
}
