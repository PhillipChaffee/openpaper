import { SourceDigest } from "../../../target/browser-store/openpaper_browser";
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
const pendingFolderSize = 4;
const invalid = "Invalid stored capture record.";
const encoder = new TextEncoder();

/** Validate filing separately from the article to keep the local form unfiled.
 * @param linked - Whether this queue accepts explicit filing.
 * @param filing - Archive, canonical folder ID, or absent for ordinary submission.
 * @param folderTitle - Literal display name required exclusively for folder drafts.
 * @returns Only the fields appropriate for the chosen destination.
 */
export function selectedTarget(
  linked: boolean,
  filing: unknown,
  folderTitle: unknown,
): CaptureTarget {
  if (filing === undefined && folderTitle === undefined) return {};
  if (linked && filing === "archive" && folderTitle === undefined)
    return { filing };
  if (linked && isCaptureFolderId(filing) && isCaptureFolderTitle(folderTitle))
    return { filing, folderTitle };
  throw Error("Invalid linked capture filing.");
}

/** Detect accidental changes to a pending folder or its display title independently of the source digest.
 * @param begin - Original frozen Begin frame.
 * @param folder - Selected canonical folder ID.
 * @param title - Exact original label, retained only while pending.
 * @returns Local checksum binding the selected folder and label to this snapshot.
 */
function binding(begin: Uint8Array, folder: string, title: string) {
  if (begin.length > frameBytes) throw Error(invalid);
  const digest = new SourceDigest();
  digest.update(encoder.encode(JSON.stringify([folder, title])));
  for (let start = 0; start < begin.length; start += chunkSize)
    digest.update(begin.subarray(start, start + chunkSize));
  return digest.finish();
}

/** Keep V1 and Archive byte pairs unchanged. A folder uses its own container.
 * @param frozen - Validated capture and explicit linked filing, if any.
 * @param receipt - Verified acknowledgement replacing the pending source on commit.
 * @returns Stored record without any display label after confirmation.
 */
export function captureRow(frozen: FrozenCapture, receipt?: Uint8Array) {
  const { begin, bytes, filing, folderTitle } = frozen;
  const snapshot = receipt ? { begin, receipt } : { begin, bytes };
  if (filing === undefined) return snapshot;
  if (filing === "archive") return { filing, snapshot };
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
  const size = field === "bytes" ? pendingFolderSize : pairSize;
  if (!linked || !record(row, size) || !isCaptureFolderId(row["filing"]))
    throw Error(invalid);
  const filing = row["filing"];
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
