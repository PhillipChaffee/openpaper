import { SourceDigest } from "../../../target/browser-store/openpaper_browser";
import type { Wire } from "./generated/wire";
import { hasFields } from "./saved-page-details";

export const passageJoinsKey = "passage-joins";

const maxJoins = 4096;

/** Check the bounded collector alphabet.
 * @param joins - Untrusted local value.
 * @returns Whether the codes are supported.
 */
function validJoins(joins: unknown): joins is string {
  return (
    typeof joins === "string" &&
    joins.length <= maxJoins &&
    !/[^tsp]/u.test(joins)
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
 * @returns A separate outbox row when the single selected quote matches its source.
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
  if (
    text === undefined ||
    !validJoins(joins) ||
    selections.length !== 1 ||
    !selection
  )
    return undefined;
  const { quote, range } = selection;
  const start = Number(range[0]);
  if (
    !/[^\p{White_Space}]/u.test(quote) ||
    Number(range[1]) - start !== Array.from(quote).length ||
    joins.length > quote.split("\n").length - 1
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
  return [passageJoinsKey, { joins, digest: digest(hash, joins) }] as const;
}

/** Validate local-only spacing evidence against the reader's independently verified Begin hash.
 * @param value - Optional structured-cloned outbox row.
 * @param hash - Frozen Begin digest.
 * @returns The original join codes, or undefined for absent or inconsistent evidence.
 */
export function readJoins(value: unknown, hash: string) {
  if (
    !value ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    !hasFields(value, "digest", "joins")
  )
    return undefined;
  if (!/^[a-f0-9]{64}$/u.test(hash)) return undefined;
  const row = value as { digest: unknown; joins: unknown };
  return validJoins(row.joins) && row.digest === digest(hash, row.joins)
    ? row.joins
    : undefined;
}
