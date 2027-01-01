import { isCaptureFolderId } from "./connected-capture-filing";
import type { Wire } from "./generated/wire";
import type { SessionIdentity } from "./session";
import {
  CapturePlan,
  SourceDigest,
} from "../../../target/browser-store/openpaper_browser";

export type ConnectedArticle = { text: string; title: string; url?: string };
export type CaptureFiling = "archive" | `folder:${string}`;
export type CaptureTarget = { filing?: CaptureFiling; folderTitle?: string };
export type ConnectedPendingCapture = ConnectedArticle &
  CaptureTarget & { id: string; beginHash?: string };
export type FrozenCapture = CaptureTarget & {
  begin: Uint8Array;
  bytes: Uint8Array;
};
type CaptureKind = "PlainText" | "BrowserSnapshot";

const metadataBytes = 262_144;
export const frameBytes = 1_048_576;
const requestBytes = 4_194_304;
const encodedSourceBytes = 349_528;
const titleScalars = 1024;
const urlScalars = 8192;
export const chunkSize = 65536;
const base64Chunk = 8192;
const articleTooLarge =
  "The article exceeds the server's 256 KiB stored item limit.";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Address the manifest to the selected service account and library.
 * @param identity - Verified reader selection.
 * @returns The named connected destination in V1 wire form.
 */
export function destination(identity: SessionIdentity) {
  const { server, account, library } = identity;
  return { Connected: { server, account, library } };
}

/** Accept an optional source URL without contacting the source host.
 * @param input - Reader-supplied source address.
 * @param kind - Acquisition mode determining linked-source privacy rules.
 * @returns Normalized HTTP(S) address when present.
 */
function sourceUrl(input: string | undefined, kind: CaptureKind) {
  if (!input?.trim()) {
    if (kind === "BrowserSnapshot")
      throw Error("A linked snapshot requires a source URL.");
    return undefined;
  }
  const url = new URL(input);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw Error(
      "Enter an HTTP or HTTPS source URL without credentials, within the URL limit.",
    );
  if (kind === "BrowserSnapshot") {
    url.search = "";
    url.hash = "";
  }
  if (Array.from(url.href).length > urlScalars)
    throw Error("The source URL exceeds the supported length.");
  return url.href;
}

/** Apply both the raw source limit and the exact stored JSON item size limit.
 * @param article - Plaintext and supported metadata from the chosen form.
 * @param bytes - Frozen UTF-8 representation of the supplied text.
 */
function validateArticle(article: ConnectedArticle, bytes: Uint8Array) {
  if (bytes.length > metadataBytes) throw Error(articleTooLarge);
  if (!article.text.trim()) throw Error("Enter some article text.");
  if (Array.from(article.title).length > titleScalars)
    throw Error("The title exceeds 1024 characters.");
  const stored = JSON.stringify({
    id: "item:00000000-0000-0000-0000-000000000000",
    text: article.text,
    title: article.title,
    url: article.url ?? null,
  });
  if (encoder.encode(stored).length > metadataBytes)
    throw Error(articleTooLarge);
}

/** Freeze the service request without copying or reserializing the Begin frame.
 * @param identity - Selected library epoch.
 * @param pending - Original frame and body stored before delivery.
 * @returns The exact HTTP request envelope.
 */
export function requestBody(identity: SessionIdentity, pending: FrozenCapture) {
  let binary = "";
  for (let start = 0; start < pending.bytes.length; start += base64Chunk) {
    binary += String.fromCharCode(
      ...pending.bytes.subarray(start, start + base64Chunk),
    );
  }
  const folder = pending.filing === "archive" ? undefined : pending.filing;
  const body = JSON.stringify({
    epoch: identity.epoch,
    frame: decoder.decode(pending.begin),
    data: btoa(binary),
    filing: folder ? "folder" : pending.filing,
    folder,
  });
  if (encoder.encode(body).length > requestBytes)
    throw Error("The capture exceeds the server request limit.");
  return body;
}

/**
 * Parse only the exact bounded HTTP envelope produced by the linked sender.
 * @param identity - Independently selected library epoch.
 * @param body - Untrusted transport payload.
 * @returns Frozen Begin and primary source bytes for Wasm validation.
 */
export function parseLinkedRequest(
  identity: SessionIdentity,
  body: string,
): FrozenCapture {
  if (
    typeof body !== "string" ||
    body.length > requestBytes ||
    encoder.encode(body).length > requestBytes
  )
    throw Error("The capture exceeds the server request limit.");
  const envelope = JSON.parse(body) as {
    epoch?: unknown;
    frame?: unknown;
    data?: unknown;
    filing?: unknown;
    folder?: unknown;
  } | null;
  if (
    !envelope ||
    envelope.epoch !== identity.epoch ||
    typeof envelope.frame !== "string" ||
    typeof envelope.data !== "string"
  )
    throw Error("Invalid linked capture request.");
  if (
    envelope.frame.length > frameBytes ||
    envelope.data.length > encodedSourceBytes
  )
    throw Error("The linked capture exceeds supported size limits.");
  const begin = encoder.encode(envelope.frame);
  if (begin.length > frameBytes)
    throw Error("The linked capture frame exceeds its byte limit.");
  const bytes = Uint8Array.from(atob(envelope.data), (letter) =>
    letter.charCodeAt(0),
  );
  const frozen: FrozenCapture = { begin, bytes };
  if (envelope.filing === "archive") frozen.filing = envelope.filing;
  if (envelope.filing === "folder" && isCaptureFolderId(envelope.folder))
    frozen.filing = envelope.folder;
  if (requestBody(identity, frozen) !== body)
    throw Error("The linked capture request must be canonical.");
  return frozen;
}

/** Read the acquisition kind and capture identity from the original Begin bytes.
 * @param begin - Stored frame to check against the independent queue selection.
 * @returns Manifest whose destination and digest are verified separately by Wasm.
 */
export function captureManifest(begin: Uint8Array) {
  const frame = JSON.parse(decoder.decode(begin)) as {
    payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } };
  };
  return frame.payload.Capture.Begin;
}

/** Recheck the original stored blob and manifest before presenting or delivering it.
 * @param plan - Wasm verifier for the independently selected destination.
 * @param frozen - Persisted capture bytes from one checkpoint.
 * @param kind - Acquisition kind fixed by the selected intake route.
 * @returns The visible pending article with its stable capture ID.
 */
export function inspect(
  plan: CapturePlan,
  frozen: FrozenCapture,
  kind: CaptureKind = "PlainText",
): ConnectedPendingCapture {
  const text = decoder.decode(frozen.bytes);
  const manifest = captureManifest(frozen.begin);
  if (
    manifest.kind !== kind ||
    manifest.payload.mime !== "text/plain" ||
    manifest.payload.status !== "Required" ||
    manifest.attachments.length !== 0 ||
    manifest.selections.length !== 0 ||
    typeof manifest.title !== "string"
  )
    throw Error("Invalid pending plaintext capture.");
  const url = sourceUrl(manifest.observed_url ?? undefined, kind);
  if (url !== (manifest.observed_url ?? undefined))
    throw Error("Invalid pending source URL.");
  const article = {
    id: plan.capture(),
    text,
    title: manifest.title,
    ...(url ? { url } : {}),
  };
  validateArticle(article, frozen.bytes);
  const chunk = plan.start_blob(BigInt(frozen.bytes.length));
  for (let start = 0; start < frozen.bytes.length; start += chunk)
    plan.update_blob(frozen.bytes.subarray(start, start + chunk));
  plan.finish_blob();
  if (kind === "BrowserSnapshot") {
    if (!("Connected" in manifest.destination))
      throw Error("Expected connected destination.");
    const { server, account, library } = manifest.destination.Connected;
    const canonical = beginFrame(
      { Connected: { server, account, library } },
      article,
      {
        kind,
        bytes: frozen.bytes,
        digest: manifest.payload.blob,
      },
    );
    if (canonical !== decoder.decode(frozen.begin))
      throw Error("The linked capture frame must be canonical.");
  }
  return {
    ...article,
    ...(frozen.filing ? { filing: frozen.filing } : {}),
    ...(frozen.folderTitle
      ? { folderTitle: frozen.folderTitle, beginHash: plan.hash() }
      : {}),
  };
}

/**
 * Serialize the fixed plaintext-only Begin form shared by staging and linked verification.
 * @param target - Destination already checked by the Wasm plan.
 * @param article - Canonical source metadata with the stable capture ID.
 * @param source - Acquisition mode, verified source bytes and digest.
 * @param source.kind - Intake route selected by the caller.
 * @param source.bytes - Exact UTF-8 bytes.
 * @param source.digest - Expected primary source hash.
 * @returns Canonical encoded wire frame.
 */
function beginFrame(
  target: Wire["CaptureEnvelopeV1"]["destination"],
  article: ConnectedPendingCapture,
  source: { kind: CaptureKind; bytes: Uint8Array; digest: string },
) {
  const begin: Wire["WireMessage"] = {
    version: "v1",
    payload: {
      Capture: {
        Begin: {
          version: "v1",
          capture: article.id,
          destination: target,
          kind: source.kind,
          observed_url: article.url ?? null,
          title: article.title,
          payload: {
            blob: source.digest,
            length: source.bytes.length,
            chunk_size: chunkSize,
            status: "Required",
            mime: "text/plain",
          },
          attachments: [],
          selections: [],
        },
      },
    },
  };
  return JSON.stringify(begin);
}

/** Build and validate a plaintext snapshot before taking the single pending slot.
 * @param identity - Independently selected connected account.
 * @param article - Reader-provided text and source metadata.
 * @param kind - Acquisition mode of the owning queue.
 * @returns Original wire Begin and UTF-8 body.
 */
export function freeze(
  identity: SessionIdentity,
  article: ConnectedArticle,
  kind: CaptureKind = "PlainText",
): FrozenCapture {
  const bytes = encoder.encode(article.text);
  if (decoder.decode(bytes) !== article.text)
    throw Error("Invalid article Unicode text.");
  if (decoder.decode(encoder.encode(article.title)) !== article.title)
    throw Error("Invalid article title Unicode text.");
  const url = sourceUrl(article.url, kind);
  const selected = {
    id: "capture:" + crypto.randomUUID(),
    text: article.text,
    title: article.title,
    ...(url ? { url } : {}),
  };
  validateArticle(selected, bytes);
  const digest = new SourceDigest();
  for (let start = 0; start < bytes.length; start += chunkSize)
    digest.update(bytes.subarray(start, start + chunkSize));
  const begin = beginFrame(destination(identity), selected, {
    kind,
    bytes,
    digest: digest.finish(),
  });
  return { begin: encoder.encode(begin), bytes };
}

/** Read the exact bounded receipt bytes, refusing oversized streaming responses.
 * @param response - Successful same-origin capture response.
 * @param signal - Optional enclosing operation deadline that also cancels streaming.
 * @returns Original bytes suitable for Wasm receipt validation.
 */
export async function readReceipt(response: Response, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) throw Error("Missing capture receipt.");
  const bytes = new Uint8Array(frameBytes);
  let length = 0;
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) return bytes.slice(0, length);
      if (chunk.value.length > bytes.length - length) {
        await reader.cancel();
        throw Error("Capture receipt exceeds the frame limit.");
      }
      bytes.set(chunk.value, length);
      length += chunk.value.length;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

/** Enforce the wire limit before copying or verifying callback-owned bytes.
 * @param receipt - Untrusted acknowledgement from the transport or saved row.
 * @returns Original bounded receipt.
 */
export function boundedReceipt(receipt: Uint8Array) {
  if (!(receipt instanceof Uint8Array) || receipt.length > frameBytes)
    throw Error("Invalid capture receipt bytes.");
  return receipt;
}

/** Extract an identifier only after the original receipt passes Wasm validation.
 * @param plan - Verifier bound to the frozen capture and destination.
 * @param receipt - Entire unmodified acknowledgement from the server.
 * @param filing - Exact linked filing for a wrapped acknowledgement. V1 uses a bare receipt.
 * @returns Item identifier for the saved article.
 */
export function receiptItem(
  plan: CapturePlan,
  receipt: Uint8Array,
  filing?: CaptureFiling,
) {
  boundedReceipt(receipt);
  if (filing === "archive") return plan.verify_archive_receipt(receipt);
  if (filing !== undefined) return plan.verify_folder_receipt(filing, receipt);
  plan.verify_receipt(receipt);
  const frame = JSON.parse(decoder.decode(receipt)) as {
    payload: { Receipt: Wire["CaptureReceiptV1"] };
  };
  return frame.payload.Receipt.item;
}
