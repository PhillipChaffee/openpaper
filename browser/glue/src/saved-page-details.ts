import type { Wire } from "./generated/wire";
import type { Details } from "./saved-page-parts";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Require an exact set of own enumerable field names in a stored record.
 * @param record - Parsed details, receipt or storage evidence.
 * @param keys - Field names permitted by its schema.
 * @returns Whether the record has precisely the required fields.
 */
export const hasFields = (record: object, ...keys: string[]) =>
  Object.keys(record).length === keys.length &&
  keys.every((key) => Object.hasOwn(record, key));

/** Read the observed address and title only after Wasm verifies the exact Begin and its receipt.
 * @param begin - Frozen page frame.
 * @returns Canonical HTTP(S) address and popup label, or null when redaction or rewriting would be necessary.
 */
export function pageMetadata(begin: Uint8Array) {
  const frame = JSON.parse(decoder.decode(begin)) as {
    payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } };
  };
  const {
    observed_url: value,
    title,
    payload,
    selections,
  } = frame.payload.Capture.Begin;
  if (!value || /[?#\p{Cc}]/u.test(value)) return null;
  const url = new URL(value);
  const quote = selections[0]?.quote ?? null;
  // Rust verifies the exact stored range before omitting a White_Space-only highlight.
  return ["https:", "http:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    url.href === value
    ? {
        url: value,
        title: title ?? null,
        label: title?.trim() || url.hostname,
        length: payload.length,
        quote:
          quote !== null && /^\p{White_Space}+$/u.test(quote) ? null : quote,
      }
    : null;
}

/** Check the shape of the Wasm result and retain its UTF-16 offsets verbatim.
 * @param raw - JSON returned by the verifier for the same visible bytes.
 * @param expected - Frozen page metadata from the receipt-verified Begin.
 * @param units - Total UTF-16 code units in the verified body.
 * @returns Only the fields displayed by the local reader, or null for inconsistent metadata.
 */
export function parseDetails(
  raw: string,
  expected: NonNullable<ReturnType<typeof pageMetadata>>,
  units: number,
): Details | null {
  const details = JSON.parse(raw) as Details;
  const { title, selection } = details;
  if (
    !hasFields(details, "url", "title", "selection") ||
    details.url !== expected.url ||
    title !== expected.title ||
    (selection === null) !== (expected.quote === null)
  )
    return null;
  if (
    selection !== null &&
    (!hasFields(selection, "start", "end") ||
      !Number.isSafeInteger(selection.start) ||
      !Number.isSafeInteger(selection.end) ||
      selection.start < 0 ||
      selection.end <= selection.start ||
      selection.end > units ||
      selection.end - selection.start !== expected.quote?.length)
  )
    return null;
  return details;
}

/** Verify the bounded source with the single-call Wasm reader.
 * @param body - Immutable local plaintext blob, within the small-page limit.
 * @param verify - Verifies exact bytes and compares details to the frozen metadata.
 * @returns The decoded page with its original UTF-16 range, or null for inconsistent details.
 */
export async function readSmallPage(
  body: Blob,
  verify: (bytes: Uint8Array, units: number) => Details | null,
) {
  const bytes = new Uint8Array(await body.arrayBuffer());
  const text = decoder.decode(bytes);
  const details = verify(bytes, text.length);
  return details && { ...details, text };
}
