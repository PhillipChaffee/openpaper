import {
  CapturePlan,
  library_key,
} from "../../../target/browser-store/openpaper_browser";
import { extensionOutbox, type Intake } from "./capture-integrity";
import type { Wire } from "./generated/wire";
import { readLongPage, type Details, type Page } from "./saved-page-parts";
import { readCheckpoint } from "./storage";

type Receipt = Pick<
  Wire["CaptureReceiptV1"],
  "capture" | "item" | "payload_hash"
> & {
  destination: { Local: string };
  version?: string;
};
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
  Evidence & {
    plan: CapturePlan;
    blob: string;
    metadata: NonNullable<ReturnType<typeof pageMetadata>>;
  };

/** Read the observed address and title only after Wasm verifies the exact Begin and its receipt.
 * @param begin - Frozen page frame.
 * @returns Canonical HTTP(S) address and popup label, or null when redaction or rewriting would be necessary.
 */
function pageMetadata(begin: Uint8Array) {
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
      const metadata = pageMetadata(saved.begin);
      if (!metadata) return null;
      return await read({
        ...saved,
        library,
        capture,
        plan,
        blob,
        metadata,
      });
    } finally {
      plan.free();
    }
  } catch {
    return null;
  }
}

/** Label a locally committed plaintext page without reading its body.
 * @param db - Caller-owned extension database with Wasm already initialized.
 * @param receipt - Popup receipt including the frozen Begin digest in payload_hash.
 * @returns Trimmed title or source hostname, or null if metadata verification fails.
 */
export async function savedPageLabel(
  db: IDBDatabase,
  receipt: Receipt,
): Promise<string | null> {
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
      return null;
    const {
      capture,
      item,
      payload_hash,
      destination: { Local },
    } = receipt;
    return await verified(db, capture, (saved) =>
      item === saved.item &&
      payload_hash === saved.hash &&
      Local === saved.library
        ? saved.metadata.label
        : null,
    );
  } catch {
    return null;
  }
}

/** Check the shape of the Wasm result and retain its UTF-16 offsets verbatim.
 * @param raw - JSON returned by the verifier for the same visible bytes.
 * @param expected - Frozen page metadata from the receipt-verified Begin.
 * @param units - Total UTF-16 code units in the verified body.
 * @returns Only the fields displayed by the local reader, or null for inconsistent metadata.
 */
function parseDetails(
  raw: string,
  expected: Verified["metadata"],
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

/** Read only the named primary blob, then recheck the publication after asynchronous I/O.
 * @param db - Open extension database.
 * @param saved - Verified publication and live Wasm plan.
 * @returns Verified page, or null on missing, inconsistent or stale input.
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
    body.size !== saved.metadata.length
  )
    return null;
  const { metadata, plan, receipt, item } = saved;
  const parse = (raw: string, units: number) =>
    parseDetails(raw, metadata, units);
  let page: Page | null;
  if (body.size <= bodyLimit) {
    const bytes = new Uint8Array(await body.arrayBuffer());
    const raw = plan.local_page_details(receipt, item, bytes);
    const text = decoder.decode(bytes);
    const details = parse(raw, text.length);
    page = details && {
      title: details.title,
      url: details.url,
      text,
      selection: details.selection,
    };
  } else {
    page = await readLongPage(
      body,
      plan.local_page_reader(receipt, item),
      parse,
    );
  }
  if (
    page?.selection &&
    page.text.slice(page.selection.start, page.selection.end) !== metadata.quote
  )
    return null;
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
 * @returns The selected or first part, with part-local UTF-16 selection and in-memory
 * navigation for multipart copies. Returns null on verification or storage failure.
 */
export async function readSavedPage(
  db: IDBDatabase,
  capture: string,
): Promise<Page | null> {
  return verified(db, capture, (saved) => readBody(db, saved));
}
