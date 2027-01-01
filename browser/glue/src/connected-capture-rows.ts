import type { FrozenCapture } from "./connected-capture-wire";

type StoredBytes<K extends "bytes" | "receipt"> = {
  begin: Uint8Array;
  filing?: "archive";
} & Record<K, Uint8Array>;

const pairSize = 2;
const invalid = "Invalid stored capture record.";

/** Keep V1 rows byte-compatible and prevent older clients from sending an archive as V1.
 * @param frozen - Validated capture and explicit linked filing, if any.
 * @param receipt - Verified acknowledgement replacing the pending source on commit.
 * @returns Untagged V1 pair or a tagged archive containing the pair.
 */
export function captureRow(frozen: FrozenCapture, receipt?: Uint8Array) {
  const { begin, bytes, filing } = frozen;
  const snapshot = receipt ? { begin, receipt } : { begin, bytes };
  return filing === "archive" ? { filing, snapshot } : snapshot;
}

/** Accept only the two fields of a frozen pair or its tagged container.
 * @param value - Untrusted IndexedDB value.
 * @returns Whether both own fields can be inspected.
 */
function pair(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === pairSize
  );
}

/** Reject mixed formats and damaged markers before selecting a delivery route.
 * @param row - Untrusted pending or saved row in the selected scope.
 * @param field - Companion bytes expected alongside the original Begin.
 * @param linked - Whether the owning queue allows explicit archive filing.
 * @returns Validated byte pair with its selected filing, or absence.
 */
export function readCaptureRow<K extends "bytes" | "receipt">(
  row: unknown,
  field: K,
  linked: boolean,
): StoredBytes<K> | undefined {
  if (row === undefined) return undefined;
  if (!pair(row)) throw Error(invalid);
  const archive = Object.hasOwn(row, "filing");
  if (archive && (!linked || row["filing"] !== "archive")) throw Error(invalid);
  const snapshot = archive ? row["snapshot"] : row;
  if (
    !pair(snapshot) ||
    !(snapshot["begin"] instanceof Uint8Array) ||
    !(snapshot[field] instanceof Uint8Array)
  )
    throw Error(invalid);
  const frozen = snapshot as StoredBytes<K>;
  return archive ? { ...frozen, filing: "archive" } : frozen;
}
