import { SourceDigest } from "../../../target/browser-store/openpaper_browser";
import { captureTagTitles, isCaptureTagFiling } from "./connected-capture-tags";
import {
  isCaptureFolderId,
  isCaptureFolderTitle,
} from "./connected-capture-filing";
import {
  frameBytes,
  chunkSize,
  type CaptureTarget,
  type FrozenCapture,
} from "./connected-capture-wire";

type StoredBytes<K extends "bytes" | "receipt"> = {
  begin: Uint8Array;
} & Record<K, Uint8Array>;
const pairSize = 2;
const pendingNamedSize = 4;
const invalid = "Invalid stored capture record.";
const encoder = new TextEncoder();

/** Validate filing separately from the article to keep the local form unfiled.
 * @param linked - Whether this queue accepts explicit filing.
 * @param filing - Archive, a folder or tag selection, or absent for ordinary submission.
 * @param labels - Literal folder title or ordered tag titles, present only for a named filing.
 * @returns Only the fields appropriate for the chosen destination.
 */
export function selectedTarget(
  linked: boolean,
  filing: unknown,
  labels: unknown,
): CaptureTarget {
  if (filing === undefined && labels === undefined) return {};
  if (linked && filing === "archive" && labels === undefined) return { filing };
  if (linked && isCaptureFolderId(filing) && isCaptureFolderTitle(labels))
    return { filing, folderTitle: labels };
  if (linked && isCaptureTagFiling(filing))
    return { filing, tagTitles: captureTagTitles(filing, labels) };
  throw Error("Invalid linked capture filing.");
}

/** Bind locally retained filing and display data to the frozen Begin.
 * @param begin - Original frozen Begin frame.
 * @param filing - Selected folder ID or tag key.
 * @param labels - Exact local display title or ordered titles.
 * @returns Digest of the serialized selection followed by the original Begin bytes.
 */
function binding(begin: Uint8Array, filing: string, labels: string | string[]) {
  if (begin.length > frameBytes) throw Error(invalid);
  const digest = new SourceDigest();
  for (const bytes of [encoder.encode(JSON.stringify([filing, labels])), begin])
    for (let start = 0; start < bytes.length; start += chunkSize)
      digest.update(bytes.subarray(start, start + chunkSize));
  return digest.finish();
}

/** Keep each explicit filing in a container that earlier readers cannot downgrade.
 * @param frozen - Validated capture and explicit linked filing, if any.
 * @param receipt - Verified acknowledgement replacing the pending source on commit.
 * @returns Stored record without any display label after confirmation.
 */
export function captureRow(frozen: FrozenCapture, receipt?: Uint8Array) {
  const { begin, bytes, filing, folderTitle } = frozen;
  const snapshot = receipt ? { begin, receipt } : { begin, bytes };
  if (filing === undefined) return snapshot;
  if (filing === "archive") return { filing, snapshot };
  if (isCaptureTagFiling(filing)) {
    if (receipt) return { filing, tagged: snapshot };
    const tagTitles = captureTagTitles(filing, frozen.tagTitles);
    return {
      filing,
      tagged: snapshot,
      tagTitles,
      binding: binding(begin, filing, tagTitles),
    };
  }
  if (receipt) return { filing, capture: snapshot };
  if (!isCaptureFolderTitle(folderTitle)) throw Error(invalid);
  return {
    filing,
    capture: snapshot,
    folderTitle,
    binding: binding(begin, filing, folderTitle),
  };
}

/** Accept only records of the expected width to prevent mixed storage formats.
 * @param value - Untrusted IndexedDB value.
 * @param size - Expected number of fields.
 * @returns Whether the record can be inspected.
 */
function record(
  value: unknown,
  size = pairSize,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === size
  );
}

/** Check both components before using any stored byte sequence.
 * @param value - Untrusted pair at the location selected by the filing.
 * @param field - Source or receipt expected alongside the original Begin.
 * @returns Exact frozen pair.
 */
function pair<K extends "bytes" | "receipt">(value: unknown, field: K) {
  if (
    !record(value) ||
    !(value["begin"] instanceof Uint8Array) ||
    !(value[field] instanceof Uint8Array)
  )
    throw Error(invalid);
  return value as StoredBytes<K>;
}

/** Reject mixed formats and damaged markers before selecting a delivery route.
 * @param row - Untrusted pending or saved row in the selected scope.
 * @param field - Companion bytes expected alongside the original Begin.
 * @param linked - Whether the owning queue allows explicit filing.
 * @returns Validated byte pair with its selected filing, or absence.
 */
export function readCaptureRow<K extends "bytes" | "receipt">(
  row: unknown,
  field: K,
  linked: boolean,
): (StoredBytes<K> & CaptureTarget) | undefined {
  if (row === undefined) return undefined;
  if (record(row)) {
    if (!Object.hasOwn(row, "filing")) return pair(row, field);
    if (linked && row["filing"] === "archive")
      return { ...pair(row["snapshot"], field), filing: "archive" };
  }
  const size = field === "bytes" ? pendingNamedSize : pairSize;
  if (!linked || !record(row, size)) throw Error(invalid);
  return namedRow(row, field);
}

/** Require the storage container, display labels and digest specific to each named filing.
 * @param row - Linked row whose top-level width was checked for this operation.
 * @param field - Source for a draft, acknowledgement for a saved row.
 * @returns Original bytes and validated selection with labels only for pending rows.
 */
function namedRow<K extends "bytes" | "receipt">(
  row: Record<string, unknown>,
  field: K,
) {
  const filing = row["filing"];
  if (isCaptureTagFiling(filing)) {
    const frozen = pair(row["tagged"], field);
    if (field === "receipt") return { ...frozen, filing };
    const tagTitles = captureTagTitles(filing, row["tagTitles"]);
    if (row["binding"] !== binding(frozen.begin, filing, tagTitles))
      throw Error(invalid);
    return { ...frozen, filing, tagTitles };
  }
  if (!isCaptureFolderId(filing)) throw Error(invalid);
  const frozen = pair(row["capture"], field);
  if (field === "receipt") return { ...frozen, filing };
  const folderTitle = row["folderTitle"];
  if (
    !isCaptureFolderTitle(folderTitle) ||
    row["binding"] !== binding(frozen.begin, filing, folderTitle)
  )
    throw Error(invalid);
  return { ...frozen, filing, folderTitle };
}
