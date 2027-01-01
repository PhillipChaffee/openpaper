/// <reference lib="dom" />
import type { Wire } from "./generated/wire";
import { commitRows, readCheckpoint } from "./storage";
import {
  CapturePlan,
  SourceDigest,
} from "../../../target/browser-store/openpaper_browser";
import { capture } from "./web";
import { extensionOutbox as queue } from "./capture-integrity";
import { stageJoins } from "./passage-joins";

const chunkSize = 65536;
const maxWireLength = 0xffff_ffff;
export type Draft = {
  native?: boolean;
  destination: { Local: string };
  begin: Uint8Array;
  item: string;
  blobs: Blob[];
};

/**
 * Hash the frozen page body for its wire descriptor.
 * @param blob - Source bytes.
 * @returns Lowercase hexadecimal SHA-256 digest.
 */
async function blobDigest(blob: Blob) {
  const digest = new SourceDigest();
  let complete = false;
  try {
    for (let start = 0; start < blob.size; start += chunkSize) {
      const part = blob.slice(start, start + chunkSize);
      digest.update(new Uint8Array(await part.arrayBuffer()));
    }
    complete = true;
    return digest.finish();
  } finally {
    if (!complete) digest.free();
  }
}

/**
 * Describe and hash an immutable file without reading its whole body into memory.
 * @param blob - Source supplied by the trusted extension UI.
 * @returns Descriptor for the frozen Begin frame.
 */
async function describe(blob: Blob): Promise<Wire["AttachmentDescriptor"]> {
  return {
    blob: await blobDigest(blob),
    length: blob.size,
    chunk_size: chunkSize,
    status: "Required",
    mime: blob.type,
  };
}

/** Keep only well-formed, bounded V1 metadata from the document title.
 * @param value - Optional unprivileged title from the page.
 * @returns The trimmed title, or undefined to omit it from the envelope.
 */
function snapshotTitle(value: unknown) {
  if (typeof value !== "string") return undefined;
  const title = value.trim();
  const maxScalars = 1024;
  const maxCodeUnits = 2048;
  if (
    title.length > maxCodeUnits ||
    !/[^\s\p{White_Space}]/u.test(title) ||
    /[\uD800-\uDFFF]/u.test(title)
  )
    return undefined;
  return Array.from(title).length <= maxScalars ? title : undefined;
}

/** Validate the wire frame and bind eligible local spacing evidence to its digest.
 * @param begin - Serialized Begin frame.
 * @param destination - Recorded destination.
 * @param source - Frozen text, selections and optional local join codes.
 * @returns The optional local layout row.
 */
function captureLayout(
  begin: Uint8Array,
  destination: Draft["destination"],
  source: Parameters<typeof stageJoins>[1],
) {
  const plan = new CapturePlan(begin, JSON.stringify(destination));
  try {
    return source.joins === undefined
      ? undefined
      : stageJoins(plan.hash(), source);
  } finally {
    plan.free();
  }
}

type PageInput = {
  url: string;
  title?: string;
  text?: string;
  file?: Blob;
  passageJoins?: string;
  selections?: Wire["CaptureEnvelopeV1"]["selections"];
};

/**
 * Stage a frozen request in extension storage before attempting local publication.
 * @param db - Extension-owned database.
 * @param library - Library selected by extension configuration.
 * @param page - Unprivileged snapshot or manually supplied URL.
 * @param page.url - Observed HTTP or HTTPS address.
 * @param page.file - Optional attachment from the extension file picker.
 * @param page.title - Optional document title for a local snapshot without attachments.
 * @param page.text - Visible page text when supplied.
 * @param page.selections - Scalar offsets relative to the frozen visible text.
 * @param page.passageJoins - Optional local boundary codes for the recorded selection.
 * @returns Stable capture ID for retries.
 */
export async function stagePage(
  db: IDBDatabase,
  library: string | { desktop: string },
  page: PageInput,
) {
  const url = new URL(page.url);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error("Enter an HTTP or HTTPS URL without credentials.");
  url.hash = "";
  url.search = "";
  const native = typeof library !== "string";
  const destination = { Local: native ? library.desktop : library };
  const id = "capture:" + crypto.randomUUID();
  const { text, file, passageJoins } = page;
  const localText = !native && !file && text !== undefined;
  const title = localText ? snapshotTitle(page.title) : undefined;
  const joins = localText ? passageJoins : undefined;
  const selections = structuredClone(page.selections ?? []);
  const blob = new Blob([text ?? url.href], { type: "text/plain" });
  if (blob.size > maxWireLength || (file && file.size > maxWireLength))
    throw new RangeError("Source exceeds the V1 capture length limit");
  const primary = await describe(blob);
  const attachment = file ? await describe(file) : undefined;
  const manifest: Wire["CaptureEnvelopeV1"] = {
    version: "v1",
    capture: id,
    destination,
    observed_url: url.href,
    title,
    kind: text === undefined ? "UrlRequest" : "BrowserSnapshot",
    payload: primary,
    attachments: attachment ? [attachment] : [],
    selections,
  };
  const frame: Wire["WireMessage"] = {
    version: "v1",
    payload: { Capture: { Begin: manifest } },
  };
  const begin = new TextEncoder().encode(JSON.stringify(frame));
  const layout = captureLayout(begin, destination, { text, selections, joins });
  const draft: Draft = {
    native,
    begin,
    destination,
    blobs: file && attachment?.blob !== primary.blob ? [blob, file] : [blob],
    item: "item:" + crypto.randomUUID(),
  };
  await commitRows(db, [...queue, id], {
    expected: 0,
    rows: [["pending", draft], ...(layout ? [layout] : [])],
  });
  return id;
}

type NativeSender = (draft: Draft) => Promise<Uint8Array>;

/**
 * Publish one pending draft or recover its persisted acknowledgement.
 * @param db - Extension-owned database.
 * @param id - Capture key from the outbox.
 * @param sender - Desktop receiver transport.
 * @returns Immutable named receipt bytes.
 */
async function resumePage(db: IDBDatabase, id: string, sender?: NativeSender) {
  const scope = [...queue, id];
  const { generation, values } = await readCheckpoint(db, scope, ["pending"]);
  const pending = values[0] as Draft | Uint8Array;
  if (pending instanceof Uint8Array) {
    return pending;
  }
  if (pending.native && !sender)
    throw new Error("Desktop transport unavailable");
  const intake =
    pending.native && sender
      ? { receipt: await sender(pending) }
      : await capture(db, { ...pending, expectedCapture: id });
  if (!intake.receipt) throw new Error("Local library receipt missing");
  await commitRows(db, scope, {
    expected: generation,
    rows: [["pending", intake.receipt]],
  });
  return intake.receipt;
}

/**
 * Replay staged captures against the destination recorded before publication.
 * @param db - Extension-owned database.
 * @param failed - Reports a request that remains pending for a later retry.
 * @param sender - Named receiver transport for desktop captures.
 * @returns The named receipts available after replay.
 */
export async function resumePages(
  db: IDBDatabase,
  failed?: (id: string, error: unknown) => void,
  sender?: NativeSender,
) {
  const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const transaction = db.transaction("rows");
    const read = transaction
      .objectStore("rows")
      .getAllKeys(IDBKeyRange.bound(queue, [...queue, []]));
    transaction.oncomplete = () => {
      resolve(read.result);
    };
    transaction.onabort = () => {
      reject(transaction.error ?? new Error("Outbox unavailable"));
    };
  });
  const receipts: Uint8Array[] = [];
  for (const key of keys) {
    if (
      !Array.isArray(key) ||
      typeof key[1] !== "string" ||
      key[2] !== "pending"
    )
      continue;
    try {
      receipts.push(await resumePage(db, key[1], sender));
    } catch (error) {
      failed?.(key[1], error);
    }
  }
  return receipts;
}
