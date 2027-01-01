import {
  CapturePlan,
  library_key,
} from "../../../target/browser-store/openpaper_browser";
import { extensionOutbox, type Intake } from "./capture-integrity";
import type { Wire } from "./generated/wire";
import { readCheckpoint } from "./storage";

type Receipt = Pick<
  Wire["CaptureReceiptV1"],
  "capture" | "item" | "payload_hash"
> & {
  destination: { Local: string };
  version?: string;
};
type Details = {
  title: string | null;
  url: string;
  selection: { start: number; end: number } | null;
};
type Page = Details & { text: string };
type Address = { library: string; capture: string };
const configuration = ["extension-configuration"];
const committedOutbox = 2;
const frameLimit = 1_048_576;
const bodyLimit = 262_144;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const hasFields = (record: object, ...keys: string[]) =>
  Object.keys(record).length === keys.length &&
  keys.every((key) => Object.hasOwn(record, key));

const sameBytes = (original: Uint8Array, other: unknown) =>
  other instanceof Uint8Array &&
  original.length === other.length &&
  original.every((byte, index) => byte === other[index]);

/** Read only an existing configuration. The extension creates this identity once.
 * @param db - Caller-owned extension database.
 * @returns Canonical library identifier, or null without a valid configuration.
 */
async function activeLibrary(db: IDBDatabase) {
  const {
    generation,
    values: [library],
  } = await readCheckpoint(db, configuration, ["library"], undefined, true);
  return generation === 1 && typeof library === "string"
    ? library_key(library)
    : null;
}

/** Read the item, intake and original acknowledgement at one instant.
 * @param db - Open extension database.
 * @param address - Selected library and capture.
 * @returns Committed publication evidence, or null for a draft or damaged binding.
 */
async function snapshot(db: IDBDatabase, address: Address) {
  const { library, capture } = address;
  const tx = db.transaction(["rows", "revisions"]);
  const [config, outbox, local] = await Promise.all([
    readCheckpoint(db, configuration, ["library"], tx, true),
    readCheckpoint(db, [...extensionOutbox, capture], ["pending"], tx, true),
    readCheckpoint(
      db,
      ["library", library],
      ["capture/" + capture, "local-item/" + capture],
      tx,
      true,
    ),
  ]);
  const [stored, item] = local.values;
  const intake = stored as Intake | undefined;
  if (
    config.generation !== 1 ||
    config.values[0] !== library ||
    outbox.generation !== committedOutbox ||
    local.generation === 0 ||
    typeof item !== "string" ||
    intake?.status !== "local-intake" ||
    !hasFields(intake, "begin", "hash", "receipt", "status") ||
    !(intake.begin instanceof Uint8Array) ||
    intake.begin.length > frameLimit ||
    typeof intake.hash !== "string" ||
    !(intake.receipt instanceof Uint8Array) ||
    intake.receipt.length > frameLimit ||
    !sameBytes(intake.receipt, outbox.values[0])
  )
    return null;
  return {
    generation: local.generation,
    item,
    begin: intake.begin,
    hash: intake.hash,
    receipt: intake.receipt,
  };
}

type Evidence = NonNullable<Awaited<ReturnType<typeof snapshot>>>;
type Verified = Address &
  Evidence & { plan: CapturePlan; blob: string; url: string };

/** Inspect the observed address only after Wasm verifies the exact Begin and its receipt.
 * @param begin - Frozen page frame.
 * @returns Original canonical HTTP(S) URL, or null when redaction or rewriting would be necessary.
 */
function observedUrl(begin: Uint8Array) {
  const frame = JSON.parse(decoder.decode(begin)) as {
    payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } };
  };
  const value = frame.payload.Capture.Begin.observed_url;
  if (!value || /[?#\p{Cc}]/u.test(value)) return null;
  const url = new URL(value);
  return ["https:", "http:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    url.href === value
    ? value
    : null;
}

/** Keep the original plan alive through the final asynchronous check.
 * @param db - Extension database owned by the caller.
 * @param capture - Requested outbox identifier.
 * @param read - Metadata comparison or verified detail read.
 * @returns Reader result, or null on any failure.
 */
async function verified<T>(
  db: IDBDatabase,
  capture: string,
  read: (page: Verified) => T | Promise<T>,
) {
  try {
    if (
      typeof capture !== "string" ||
      !/^capture:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(capture)
    )
      return null;
    const library = await activeLibrary(db);
    if (!library) return null;
    const saved = await snapshot(db, { library, capture });
    if (!saved) return null;
    const plan = new CapturePlan(
      saved.begin,
      JSON.stringify({ Local: library }),
    );
    try {
      if (plan.capture() !== capture || plan.hash() !== saved.hash) return null;
      const blob = plan.local_page_blob(saved.receipt, saved.item);
      const url = observedUrl(saved.begin);
      if (!url) return null;
      return await read({ ...saved, library, capture, plan, blob, url });
    } finally {
      plan.free();
    }
  } catch {
    return null;
  }
}

/** Check whether an acknowledgement names a locally committed plaintext page.
 * @param db - Caller-owned extension database with Wasm already initialized.
 * @param receipt - Popup receipt including the frozen Begin digest in payload_hash.
 * @returns False when metadata verification fails. Eligibility never reads the body.
 */
export async function canReadSavedPage(
  db: IDBDatabase,
  receipt: Receipt,
): Promise<boolean> {
  try {
    const version = "version" in receipt;
    if (
      (version && receipt.version !== "v1") ||
      !hasFields(
        receipt,
        "capture",
        "item",
        "destination",
        "payload_hash",
        ...(version ? ["version"] : []),
      ) ||
      !hasFields(receipt.destination, "Local")
    )
      return false;
    const {
      capture,
      item,
      payload_hash,
      destination: { Local },
    } = receipt;
    return (
      (await verified(
        db,
        capture,
        (saved) =>
          item === saved.item &&
          payload_hash === saved.hash &&
          Local === saved.library,
      )) === true
    );
  } catch {
    return false;
  }
}

/** Check the shape of the Wasm result and retain its UTF-16 offsets verbatim.
 * @param raw - JSON returned by the verifier for the same visible bytes.
 * @param url - Canonical observed URL in the verified Begin.
 * @param text - Strict UTF-8 decoding that retains a literal byte-order mark.
 * @returns Only the fields displayed by the local reader, or null for inconsistent metadata.
 */
function displayPage(raw: string, url: string, text: string): Page | null {
  const details = JSON.parse(raw) as Details;
  const { title, selection } = details;
  if (
    !hasFields(details, "url", "title", "selection") ||
    details.url !== url ||
    !(title === null || typeof title === "string")
  )
    return null;
  if (
    selection !== null &&
    (!hasFields(selection, "start", "end") ||
      !Number.isSafeInteger(selection.start) ||
      !Number.isSafeInteger(selection.end) ||
      selection.start < 0 ||
      selection.end <= selection.start ||
      selection.end > text.length)
  )
    return null;
  return { title, url, text, selection };
}

/** Read only the named primary blob, then recheck the publication after asynchronous I/O.
 * @param db - Open extension database.
 * @param saved - Verified publication and live Wasm plan.
 * @returns Verified page, or null on missing, oversized or stale input.
 */
async function readBody(db: IDBDatabase, saved: Verified) {
  const {
    generation,
    values: [body],
  } = await readCheckpoint(
    db,
    ["library", saved.library],
    ["blob/" + saved.blob],
    undefined,
    true,
  );
  if (
    generation !== saved.generation ||
    !(body instanceof Blob) ||
    !body.size ||
    body.size > bodyLimit
  )
    return null;
  const bytes = new Uint8Array(await body.arrayBuffer());
  const details = saved.plan.local_page_details(
    saved.receipt,
    saved.item,
    bytes,
  );
  const page = displayPage(details, saved.url, decoder.decode(bytes));
  const current = await snapshot(db, saved);
  if (
    !current ||
    current.generation !== generation ||
    current.item !== saved.item ||
    current.hash !== saved.hash ||
    !sameBytes(saved.begin, current.begin) ||
    !sameBytes(saved.receipt, current.receipt)
  )
    return null;
  return page;
}

/** Load a verified local page without replay, repair or external reads.
 * @param db - Caller-owned extension database with Wasm already initialized.
 * @param capture - Canonical capture ID selected in the extension.
 * @returns Exact text and optional title and UTF-16 selection, or null on any failure.
 */
export async function readSavedPage(
  db: IDBDatabase,
  capture: string,
): Promise<Page | null> {
  return verified(db, capture, (saved) => readBody(db, saved));
}
