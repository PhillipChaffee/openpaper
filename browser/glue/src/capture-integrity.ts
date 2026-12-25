import type { CapturePlan } from "../../../target/browser-store/openpaper_browser";

/** Frozen browser capture and its persisted publication outcome. */
export type Intake = {
  begin: Uint8Array;
  hash: string;
  receipt?: Uint8Array;
  status: "queued" | "local-intake";
};

/**
 * Verify one immutable blob outside the publication transaction.
 * @param plan - Rust verifier for the original manifest.
 * @param blob - Source bytes owned by this capture.
 * @returns Verified blob record for the publication transaction.
 */
export async function verifyBlob(plan: CapturePlan, blob: Blob) {
  const chunk = plan.start_blob(BigInt(blob.size));
  for (let start = 0; start < blob.size; start += chunk) {
    const slice = blob.slice(start, start + chunk);
    plan.update_blob(new Uint8Array(await slice.arrayBuffer()));
  }
  return ["blob/" + plan.finish_blob(), blob] as [string, Blob];
}

/**
 * Recheck the persisted outcome against the frozen manifest before acknowledging a retry.
 * @param plan - Original capture and destination selected by the caller.
 * @param prior - Stored intake from the same snapshot as the source blobs.
 * @param binding - Local publication metadata.
 * @param binding.local - Whether the destination guarantees a local receipt.
 * @param binding.committedItem - Original local item read alongside the receipt.
 */
function verifyOutcome(
  plan: CapturePlan,
  prior: Intake,
  binding: { local: boolean; committedItem: unknown },
) {
  const { local, committedItem } = binding;
  if (local) {
    if (
      prior.status !== "local-intake" ||
      !(prior.receipt instanceof Uint8Array)
    )
      throw new Error("Invalid local capture outcome");
    if (typeof committedItem !== "string")
      throw new DOMException(
        "Cannot verify the original local capture item. The saved data is unchanged.",
        "UnboundCaptureError",
      );
    plan.verify_local_receipt(prior.receipt, committedItem);
  } else if (prior.status !== "queued" || prior.receipt !== undefined) {
    throw new Error("Invalid queued capture outcome");
  }
}

/**
 * Stream each required stored blob and check its digest against its own database key.
 * @param plan - Manifest verifier shared with first publication.
 * @param keys - Distinct expected blob keys in checkpoint order.
 * @param stored - Blob rows from the same checkpoint as the intake.
 */
async function verifyStoredBlobs(
  plan: CapturePlan,
  keys: string[],
  stored: unknown[],
) {
  for (const [index, key] of keys.entries()) {
    const blob = stored[index];
    if (!(blob instanceof Blob)) throw new Error("Missing stored capture blob");
    const [actual] = await verifyBlob(plan, blob);
    if (actual !== key) throw new Error("Stored capture blobs switched");
  }
}

/**
 * Validate a retry against one consistent snapshot without republishing the capture.
 * @param plan - Original manifest verifier.
 * @param prior - Persisted intake.
 * @param retry - Frozen request and rows read alongside the intake.
 * @param retry.frozen - Exact original Begin bytes.
 * @param retry.local - Whether the destination is a local library.
 * @param retry.committedItem - Independent item binding for local publications.
 * @param retry.blobKeys - Ordered keys from the original manifest.
 * @param retry.stored - Corresponding persisted source rows.
 */
export async function verifyReplay(
  plan: CapturePlan,
  prior: Intake,
  retry: {
    frozen: Uint8Array;
    local: boolean;
    committedItem: unknown;
    blobKeys: string[];
    stored: unknown[];
  },
) {
  const { frozen, blobKeys, stored } = retry;
  if (
    !(prior.begin instanceof Uint8Array) ||
    prior.hash !== plan.hash() ||
    prior.begin.length !== frozen.length ||
    !prior.begin.every((byte, index) => byte === frozen[index])
  ) {
    throw new Error("Capture ID already has a different request");
  }
  verifyOutcome(plan, prior, retry);
  await verifyStoredBlobs(plan, blobKeys, stored);
}
