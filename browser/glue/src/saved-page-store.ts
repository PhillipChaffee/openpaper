import {
  CapturePlan,
  library_key,
} from "../../../target/browser-store/openpaper_browser";
import { extensionOutbox, type Intake } from "./capture-integrity";
import type { Wire } from "./generated/wire";
import {
  hasFields,
  pageMetadata,
  parseDetails,
  readSmallPage,
} from "./saved-page-details";
import { readLongPage, type Details, type Page } from "./saved-page-parts";
import {
  canRestorePassage,
  passageLayoutKeys,
  readJoins,
} from "./passage-joins";
import { savedCopyReader } from "./saved-note-store";
import { readCheckpoint } from "./storage";

type Receipt = Pick<
  Wire["CaptureReceiptV1"],
  "capture" | "item" | "payload_hash"
> & {
  destination: { Local: string };
  version?: string;
};
type Lookup = { capture: string; includeLayout?: boolean };
type Address = Lookup & { library: string };
type ReceiptLookup = { receipt: Receipt; includeLayout?: boolean };
const configuration = ["extension-configuration"];
const committedOutbox = 2;
const frameLimit = 1_048_576;
const bodyLimit = 262_144;
const capturePattern = /^capture:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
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
  const keys = address.includeLayout
    ? ["pending", ...passageLayoutKeys]
    : ["pending"];
  const [config, outbox, local] = await Promise.all([
    readCheckpoint(db, configuration, ["library"], tx, true),
    readCheckpoint(db, [...extensionOutbox, capture], keys, tx, true),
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
    layout: outbox.values.slice(1),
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
    joins: ReturnType<typeof readJoins>;
    metadata: NonNullable<ReturnType<typeof pageMetadata>>;
  };

/** Keep the original plan alive through the final asynchronous check.
 * @param db - Extension database owned by the caller.
 * @param lookup - Requested capture and optional layout lookup.
 * @param read - Metadata comparison or verified detail read.
 * @returns Reader result, or null on any failure.
 */
async function verified<T>(
  db: IDBDatabase,
  lookup: Lookup,
  read: (page: Verified) => T | Promise<T>,
) {
  try {
    const { capture } = lookup;
    if (typeof capture !== "string" || !capturePattern.test(capture))
      return null;
    const library = await activeLibrary(db);
    if (!library) return null;
    const saved = await snapshot(db, { library, ...lookup });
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
        ...lookup,
        joins: readJoins(saved.layout, saved.hash, metadata.quote),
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

/** Bind a caller's receipt to the same committed evidence before reading from the page.
 * @param db - Caller-owned extension database.
 * @param request - Original acknowledgement or versionless fields and optional layout lookup.
 * @param read - Reader for the bound publication.
 * @returns Reader result, or null for a malformed or unmatched receipt.
 */
async function withReceipt<T>(
  db: IDBDatabase,
  request: ReceiptLookup,
  read: (page: Verified) => T | Promise<T>,
) {
  try {
    const { receipt } = request;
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
    return await verified(
      db,
      { capture, includeLayout: request.includeLayout ?? false },
      (saved) =>
        item === saved.item &&
        payload_hash === saved.hash &&
        Local === saved.library
          ? read(saved)
          : null,
    );
  } catch {
    return null;
  }
}

/** Describe a locally committed page from its receipt-bound metadata alone.
 * @param db - Caller-owned extension database with Wasm already initialized.
 * @param receipt - Popup receipt including the frozen Begin digest in payload_hash.
 * @returns Trimmed title or source hostname and whether a nonblank quote has sufficient spacing evidence for restoration,
 * or null if metadata verification fails.
 */
export async function savedPageSummary(db: IDBDatabase, receipt: Receipt) {
  const summary = await withReceipt(
    db,
    { receipt, includeLayout: true },
    ({ metadata, joins }) => ({
      label: metadata.label,
      hasPassage: canRestorePassage(metadata.quote, joins),
    }),
  );
  if (summary) return summary;
  const label = await savedPageLabel(db, receipt);
  return label === null ? null : { label, hasPassage: false };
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
  return withReceipt(db, { receipt }, ({ metadata }) => metadata.label);
}

/** Compare the publication snapshot after reading source bytes and checking the active tab.
 * @param saved - Initial verified publication.
 * @param latest - Final committed snapshot.
 * @returns Whether the same publication is still current.
 */
function samePublication(saved: Evidence, latest: Evidence) {
  return (
    latest.generation === saved.generation &&
    latest.item === saved.item &&
    latest.hash === saved.hash &&
    sameBytes(saved.begin, latest.begin) &&
    sameBytes(saved.receipt, latest.receipt)
  );
}

type VerifiedBody = {
  page: Page;
  selection: Details["selection"];
  joins: string | undefined | null;
};

/** Read only the named primary blob, then recheck the publication after asynchronous I/O.
 * @param db - Open extension database.
 * @param saved - Verified publication and live Wasm plan.
 * @param current - Optional check of the verified selection before the final publication snapshot.
 * @returns Verified page, or null on missing, inconsistent or stale input.
 */
async function readBody(
  db: IDBDatabase,
  saved: Verified,
  current?: (selection: Details["selection"]) => Promise<boolean>,
): Promise<VerifiedBody | null> {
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
  let selection: Details["selection"] = null;
  const parse = (raw: string, units: number) => {
    const details = parseDetails(raw, metadata, units);
    selection = details?.selection ?? null;
    return details;
  };
  let page: Page | null;
  if (body.size <= bodyLimit) {
    page = await readSmallPage(body, (bytes, units) =>
      parse(plan.local_page_details(receipt, item, bytes), units),
    );
  } else {
    page = await readLongPage(
      body,
      plan.local_page_reader(receipt, item),
      parse,
    );
  }
  if (
    !page ||
    (page.selection &&
      page.text.slice(page.selection.start, page.selection.end) !==
        metadata.quote)
  )
    return null;
  if (current && !(await current(selection))) return null;
  const latest = await snapshot(db, saved);
  if (!latest || !samePublication(saved, latest)) return null;
  const joins = readJoins(latest.layout, saved.hash, metadata.quote);
  const stableJoins = saved.joins === joins ? joins : null;
  return { page, selection, joins: stableJoins };
}

/** Read the verified page and an optional action for its original passage.
 * The action reopens the extension database each time. Initial page reads omit all note data.
 */
export const readSavedCopy = savedCopyReader(verified, readBody);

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
  return (await readSavedCopy(db, capture))?.page ?? null;
}

/** Exact source identity and half-open whole-page UTF-16 range for a saved selection. */
export type SavedPassage = {
  url: string;
  blob: string;
  length: number;
  start: number;
  end: number;
  /** One code per projected node boundary: t for tight, s for rendered space, p for paragraph. Empty means one node. Absent means legacy layout is unknown. */
  joins?: string;
};

/** Verify a selected passage against the original committed UTF-8 bytes.
 * @param db - Caller-owned extension database with Wasm already initialized.
 * @param receipt - Popup receipt identifying the local publication.
 * @param current - Optional final tab check before revalidating the publication.
 * @returns Source URL, lowercase SHA-256 digest, byte length and whole-page UTF-16
 * offsets, plus local join codes when verified. Returns null for a missing selection, changed publication or verification failure.
 */
export async function readSavedPassage(
  db: IDBDatabase,
  receipt: Receipt,
  current?: () => Promise<boolean>,
): Promise<SavedPassage | null> {
  return withReceipt(db, { receipt, includeLayout: true }, async (saved) => {
    if (!saved.metadata.quote) return null;
    const body = await readBody(db, saved, current);
    if (!body?.selection || body.joins === null) return null;
    return {
      url: saved.metadata.url,
      blob: saved.blob,
      length: saved.metadata.length,
      ...body.selection,
      ...(body.joins === undefined ? {} : { joins: body.joins }),
    };
  });
}
