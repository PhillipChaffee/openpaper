import type { Wire } from "./generated/wire";
import type { SessionIdentity } from "./session";
import {
  CapturePlan,
  SourceDigest,
} from "../../../target/browser-store/openpaper_browser";

export type ConnectedArticle = { text: string; title: string; url?: string };
export type ConnectedPendingCapture = ConnectedArticle & { id: string };
export type FrozenCapture = { begin: Uint8Array; bytes: Uint8Array };

const metadataBytes = 262_144;
const frameBytes = 1_048_576;
const requestBytes = 4_194_304;
const titleScalars = 1024;
const urlScalars = 8192;
const chunkSize = 65536;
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
 * @returns Normalized HTTP(S) address when present.
 */
function sourceUrl(input?: string) {
  if (!input?.trim()) return undefined;
  const url = new URL(input);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    Array.from(url.href).length > urlScalars
  )
    throw Error(
      "Enter an HTTP or HTTPS source URL without credentials, within the URL limit.",
    );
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
  const body = JSON.stringify({
    epoch: identity.epoch,
    frame: decoder.decode(pending.begin),
    data: btoa(binary),
  });
  if (encoder.encode(body).length > requestBytes)
    throw Error("The capture exceeds the server request limit.");
  return body;
}

/** Recheck the original stored blob and manifest before presenting or delivering it.
 * @param plan - Wasm verifier for the independently selected destination.
 * @param frozen - Persisted capture bytes from one checkpoint.
 * @returns The visible pending article with its stable capture ID.
 */
export function inspect(
  plan: CapturePlan,
  frozen: FrozenCapture,
): ConnectedPendingCapture {
  const text = decoder.decode(frozen.bytes);
  const frame = JSON.parse(decoder.decode(frozen.begin)) as {
    payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } };
  };
  const manifest = frame.payload.Capture.Begin;
  if (
    manifest.kind !== "PlainText" ||
    manifest.payload.mime !== "text/plain" ||
    manifest.payload.status !== "Required" ||
    manifest.attachments.length !== 0 ||
    manifest.selections.length !== 0 ||
    typeof manifest.title !== "string"
  )
    throw Error("Invalid pending plaintext capture.");
  const url = sourceUrl(manifest.observed_url ?? undefined);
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
  return article;
}

/** Build and validate a plaintext snapshot before taking the single pending slot.
 * @param identity - Independently selected connected account.
 * @param article - Reader-provided text and source metadata.
 * @returns Original wire Begin and UTF-8 body.
 */
export function freeze(
  identity: SessionIdentity,
  article: ConnectedArticle,
): FrozenCapture {
  const bytes = encoder.encode(article.text);
  if (decoder.decode(bytes) !== article.text)
    throw Error("Invalid article Unicode text.");
  if (decoder.decode(encoder.encode(article.title)) !== article.title)
    throw Error("Invalid article title Unicode text.");
  const url = sourceUrl(article.url);
  validateArticle(
    { text: article.text, title: article.title, ...(url ? { url } : {}) },
    bytes,
  );
  const digest = new SourceDigest();
  for (let start = 0; start < bytes.length; start += chunkSize)
    digest.update(bytes.subarray(start, start + chunkSize));
  const begin: Wire["WireMessage"] = {
    version: "v1",
    payload: {
      Capture: {
        Begin: {
          version: "v1",
          capture: "capture:" + crypto.randomUUID(),
          destination: destination(identity),
          kind: "PlainText",
          observed_url: url ?? null,
          title: article.title,
          payload: {
            blob: digest.finish(),
            length: bytes.length,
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
  return { begin: encoder.encode(JSON.stringify(begin)), bytes };
}

/** Read the exact bounded receipt bytes, refusing oversized streaming responses.
 * @param response - Successful same-origin capture response.
 * @returns Original bytes suitable for Wasm receipt validation.
 */
export async function readReceipt(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw Error("Missing capture receipt.");
  const bytes = new Uint8Array(frameBytes);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return bytes.slice(0, length);
      if (chunk.value.length > bytes.length - length) {
        await reader.cancel();
        throw Error("Capture receipt exceeds the frame limit.");
      }
      bytes.set(chunk.value, length);
      length += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Extract an identifier only after the original receipt passes Wasm validation.
 * @param plan - Verifier bound to the frozen capture and destination.
 * @param receipt - Entire unmodified acknowledgement from the server.
 * @returns Item identifier for the saved article.
 */
export function receiptItem(plan: CapturePlan, receipt: Uint8Array) {
  plan.verify_receipt(receipt);
  const frame = JSON.parse(decoder.decode(receipt)) as {
    payload: { Receipt: Wire["CaptureReceiptV1"] };
  };
  return frame.payload.Receipt.item;
}
