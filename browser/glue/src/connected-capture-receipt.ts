import type { CapturePlan } from "../../../target/browser-store/openpaper_browser";
import { captureTagIds, isCaptureTagFiling } from "./connected-capture-tags";
import { frameBytes, type CaptureFiling } from "./connected-capture-wire";
import type { Wire } from "./generated/wire";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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
  if (isCaptureTagFiling(filing))
    return plan.verify_tagged_receipt(
      JSON.stringify(captureTagIds(filing)),
      receipt,
    );
  if (filing !== undefined) return plan.verify_folder_receipt(filing, receipt);
  plan.verify_receipt(receipt);
  const frame = JSON.parse(decoder.decode(receipt)) as {
    payload: { Receipt: Wire["CaptureReceiptV1"] };
  };
  return frame.payload.Receipt.item;
}
