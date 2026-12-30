import { commitRows, readCheckpoint } from "./storage";
import type { Wire } from "./generated/wire";
import type { CapturePlan } from "../../../target/browser-store/openpaper_browser";

export const extensionOutbox = ["extension-outbox"] as const;

type StoredDraft = {
  native?: unknown;
  destination?: { Local?: unknown };
  begin?: unknown;
  item?: unknown;
  blobs?: unknown;
};

/**
 * Compare encoded manifests byte for byte.
 * @param begin - Stored frame whose type is untrusted.
 * @param frozen - Encoded Begin used to construct the verifier.
 * @returns Whether both frames are identical.
 */
function sameBegin(begin: unknown, frozen: Uint8Array) {
  return (
    begin instanceof Uint8Array &&
    begin.length === frozen.length &&
    begin.every((byte, index) => byte === frozen[index])
  );
}

/**
 * Read the original staged identity surviving an interrupted local extension publication.
 * The original pending draft is the first generation of its outbox scope.
 * @param db - Extension-owned database.
 * @param library - Library named by the validated capture.
 * @param capture - Frozen request identity and exact Begin.
 * @param capture.id - Capture ID from the verifier.
 * @param capture.frozen - Encoded Begin used to construct the verifier.
 * @returns Independent item evidence and its generation, if the draft still matches.
 */
async function readStagedItem(
  db: IDBDatabase,
  library: string,
  capture: { id: string; frozen: Uint8Array },
) {
  const scope = [...extensionOutbox, capture.id];
  const { generation, values } = await readCheckpoint(db, scope, ["pending"]);
  const staged = values[0] as StoredDraft | undefined;
  if (
    generation !== 1 ||
    staged?.destination?.Local !== library ||
    Object.keys(staged.destination).length !== 1 ||
    (staged.native !== undefined && staged.native !== false) ||
    typeof staged.item !== "string" ||
    !Array.isArray(staged.blobs) ||
    staged.blobs.some((blob: unknown) => !(blob instanceof Blob)) ||
    !sameBegin(staged.begin, capture.frozen)
  )
    return undefined;
  return { item: staged.item, witness: { scope, generation } };
}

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
 * Validate a retry without republishing the capture, restoring an independently staged item if needed.
 * @param db - Open authoritative database.
 * @param plan - Original manifest verifier.
 * @param recovery - Persisted intake and evidence for the original publication.
 * @param recovery.prior - Durable intake being replayed.
 * @param recovery.destination - Validated capture destination.
 * @param recovery.retry - Frozen request and rows read alongside the intake.
 * @param recovery.retry.frozen - Exact original Begin bytes.
 * @param recovery.retry.committedItem - Independent item binding for local publications.
 * @param recovery.retry.blobKeys - Ordered keys from the original manifest.
 * @param recovery.retry.stored - Corresponding persisted source rows.
 * @param recovery.publication - Checkpoint used when restoring a missing local item binding.
 * @param recovery.publication.scope - Library database namespace.
 * @param recovery.publication.generation - Generation read with the stored intake.
 * @param recovery.publication.itemKey - Key for the restored item binding.
 */
export async function replayCapture(
  db: IDBDatabase,
  plan: CapturePlan,
  recovery: {
    prior: Intake;
    destination: Wire["CaptureEnvelopeV1"]["destination"];
    retry: {
      frozen: Uint8Array;
      committedItem: unknown;
      blobKeys: string[];
      stored: unknown[];
    };
    publication: { scope: string[]; generation: number; itemKey: string };
  },
) {
  const { prior, destination, retry, publication } = recovery;
  const { frozen, committedItem, blobKeys, stored } = retry;
  if (prior.hash !== plan.hash() || !sameBegin(prior.begin, frozen)) {
    throw new Error("Capture ID already has a different request");
  }
  const staged =
    committedItem === undefined && "Local" in destination
      ? await readStagedItem(db, destination.Local, {
          id: plan.capture(),
          frozen,
        })
      : undefined;
  verifyOutcome(plan, prior, {
    local: "Local" in destination,
    committedItem: staged?.item ?? committedItem,
  });
  await verifyStoredBlobs(plan, blobKeys, stored);
  if (staged)
    await commitRows(db, publication.scope, {
      expected: publication.generation,
      rows: [[publication.itemKey, staged.item]],
      witness: staged.witness,
    });
}
