/// <reference lib="dom" />

import { commitRows, openStore, readCheckpoint } from "./storage";
import initializeStore, {
  CapturePlan,
  prepare_edit,
  prepare_page,
} from "../../../target/browser-store/openpaper_browser";
import type { Wire } from "./generated/wire";

export { initializeStore };

type Mutation = Wire["MutationEnvelopeV1"];
type Binding = {
  local: string;
  remote: Mutation["identity"]["destination"];
  epoch: string;
  device: string;
  incarnation: string;
  last_sequence: number;
};
const initialRevision = 0n;
type Image = { revision: bigint; bytes: Uint8Array };

/**
 * Name the confirmed replica independently of the optimistic local state.
 * @param binding - Complete identity of the replicated projection.
 * @returns Ordered namespace components for its checkpoint.
 */
function confirmedScope(binding: Binding) {
  return [
    "confirmed",
    binding.local,
    binding.remote.server,
    binding.remote.account,
    binding.remote.library,
    binding.epoch,
    binding.device,
    binding.incarnation,
  ];
}

/**
 * Reopen an existing replica for the independently selected account and library.
 * @param db - Open authoritative database.
 * @param selection - Target chosen by the active remote session.
 * @param selection.local - Selected local replica.
 * @param selection.destination - Destination of the active remote session.
 * @param operation - Pending operation to recover in this replica.
 * @returns The durable binding, pending write and confirmed projection.
 */
export async function selectReplica(
  db: IDBDatabase,
  selection: { local: string; destination: Binding["remote"] },
  operation: string,
) {
  const {
    local,
    destination: { server, account, library },
  } = selection;
  const {
    values: [saved, pending],
  } = await readCheckpoint(
    db,
    ["library", local],
    ["binding", "outbox/" + operation],
  );
  if (typeof saved !== "string") throw new Error("No connected replica");
  const binding = JSON.parse(saved) as Binding | null;
  if (
    !binding ||
    binding.local !== local ||
    binding.remote.server !== server ||
    binding.remote.account !== account ||
    binding.remote.library !== library
  ) {
    throw new Error("Replica does not belong to the selected destination");
  }
  const {
    values: [state, cursor],
  } = await readCheckpoint(db, confirmedScope(binding), ["state", "cursor"]);
  return { binding, pending, state, cursor };
}

/**
 * Apply a command against the caller-selected library and replica binding.
 * @param db - Open authoritative database.
 * @param request - Inputs for the proposed transition.
 * @param request.library - Local library selected by the caller.
 * @param request.binding - Replica configuration at the selected checkpoint.
 * @param request.command - Validated library operation.
 * @param request.identity - Connected operation identity when bound.
 * @returns Persisted revision and retry status.
 */
export async function applyEdit(
  db: IDBDatabase,
  request: {
    library: string;
    binding: Binding | null;
    command: Mutation["command"];
    identity: Mutation["identity"] | null;
  },
) {
  const { library, binding, command, identity } = structuredClone(request);
  const scope = ["library", library];
  const receiptKey = "receipt/" + (identity?.operation ?? "");
  const { generation, values } = await readCheckpoint(db, scope, [
    "state",
    receiptKey,
  ]);
  const state = values[0] as Image | undefined;
  const prior = values[1] as Image | undefined;
  const edit = prepare_edit(
    JSON.stringify([library, binding, command, identity]),
    state?.revision ?? initialRevision,
    state?.bytes ?? new Uint8Array(),
    prior?.revision ?? initialRevision,
    prior?.bytes ?? new Uint8Array(),
  );
  try {
    if (edit.replay) return { revision: edit.revision, replay: true };
    const rows: [string, unknown][] = [
      ["state", { revision: edit.revision, bytes: edit.state }],
      ["binding", edit.binding],
      [
        identity ? receiptKey : "local-receipt/" + String(edit.revision),
        { revision: edit.revision, bytes: edit.receipt },
      ],
    ];
    if (identity) {
      rows.push([
        "outbox/" + identity.operation,
        {
          destination: identity.destination,
          hash: edit.hash,
          bytes: edit.request,
        },
      ]);
    }
    const committed = await commitRows(db, scope, {
      expected: generation,
      rows,
    });
    return {
      revision: edit.revision,
      replay: false,
      durability: committed.durability,
    };
  } finally {
    edit.free();
  }
}

/**
 * Request persistent storage and describe local-only data retention.
 * @param manager - Browser storage capability interface.
 * @returns Retention message and persistence grant.
 */
export async function storageCapability(
  manager: Partial<Pick<StorageManager, "persist">>,
) {
  const persistent = (await manager.persist?.()) ?? false;
  return {
    persistent,
    message: persistent
      ? "Persistent storage granted. Removing browser data deletes local-only work."
      : "Browser eviction or data removal can delete local-only work.",
  };
}

/**
 * Advance the cursor and confirmed projection together for the chosen replica.
 * @param db - Open authoritative database.
 * @param request - Inputs for the proposed transition.
 * @param request.binding - Replica configuration at the selected checkpoint.
 * @param request.expectedCursor - Opaque continuation supplied with the read.
 * @param request.frame - Original server response bytes.
 * @returns Committed checkpoint generation.
 */
export async function applyPage(
  db: IDBDatabase,
  request: {
    binding: Binding;
    expectedCursor: string | null;
    frame: Uint8Array;
  },
) {
  const binding = structuredClone(request.binding);
  const expectedCursor = request.expectedCursor;
  const frame = new Uint8Array(request.frame);
  const scope = confirmedScope(binding);
  const { generation, values } = await readCheckpoint(db, scope, [
    "state",
    "cursor",
  ]);
  if ((values[1] ?? null) !== expectedCursor) throw new Error("Cursor changed");
  const state = values[0] as (Image & { position: number }) | undefined;
  const page = prepare_page(
    JSON.stringify(binding),
    state?.revision ?? initialRevision,
    state?.position ?? 0,
    state?.bytes ?? new Uint8Array(),
    frame,
  );
  try {
    return await commitRows(db, scope, {
      expected: generation,
      rows: [
        ["cursor", page.cursor],
        [
          "state",
          {
            revision: page.revision,
            position: page.position,
            bytes: page.state,
          },
        ],
      ],
    });
  } finally {
    page.free();
  }
}

type Destination = Wire["CaptureEnvelopeV1"]["destination"];
/**
 * Choose the storage namespace from the requested capture destination.
 * @param destination - Named local or connected library.
 * @returns Components of its database key.
 */
function captureScope(destination: Destination) {
  return "Local" in destination
    ? ["library", destination.Local]
    : [
        "capture",
        destination.Connected.server,
        destination.Connected.account,
        destination.Connected.library,
      ];
}

type Intake = {
  begin: Uint8Array;
  hash: string;
  receipt?: Uint8Array;
  status: "queued" | "local-intake";
};

/**
 * Prepare the inbox edit and receipt that accompany local capture publication.
 * @param library - Local destination library.
 * @param item - Inbox item to introduce.
 * @param state - Previously committed local snapshot.
 * @returns Inbox projection and receipt records.
 */
function localIntakeRows(
  library: string,
  item: string,
  state: Image | undefined,
) {
  const edit = prepare_edit(
    JSON.stringify([library, null, { command: "Add", item }, null]),
    state?.revision ?? initialRevision,
    state?.bytes ?? new Uint8Array(),
    initialRevision,
    new Uint8Array(),
  );
  try {
    return [
      ["state", { revision: edit.revision, bytes: edit.state }],
      [
        "local-receipt/" + String(edit.revision),
        { revision: edit.revision, bytes: edit.receipt },
      ],
    ] as [string, unknown][];
  } finally {
    edit.free();
  }
}

/**
 * Verify one immutable blob outside the publication transaction.
 * @param plan - Rust verifier for the original manifest.
 * @param blob - Source bytes owned by this capture.
 * @returns Verified blob record for the publication transaction.
 */
async function verifyBlob(plan: CapturePlan, blob: Blob) {
  const chunk = plan.start_blob(BigInt(blob.size));
  for (let start = 0; start < blob.size; start += chunk) {
    const slice = blob.slice(start, start + chunk);
    plan.update_blob(new Uint8Array(await slice.arrayBuffer()));
  }
  return ["blob/" + plan.finish_blob(), blob] as [string, Blob];
}

/**
 * Commit verified source blobs and the local intake or connected queue record together.
 * @param db - Open authoritative database.
 * @param request - Inputs for the proposed transition.
 * @param request.destination - Destination selected at capture time.
 * @param request.begin - Original encoded capture manifest.
 * @param request.item - Item identity for local intake.
 * @param request.blobs - Immutable source materials.
 * @returns Durable intake record for this capture.
 */
export async function capture(
  db: IDBDatabase,
  request: {
    destination: Destination;
    begin: Uint8Array;
    item: string;
    blobs: readonly Blob[];
  },
) {
  const destination = structuredClone(request.destination);
  const blobs = structuredClone(request.blobs);
  const item = request.item;
  const frozen = new Uint8Array(request.begin);
  const plan = new CapturePlan(frozen, JSON.stringify(destination));
  try {
    const scope = captureScope(destination);
    const captureKey = "capture/" + plan.capture();
    const { generation, values } = await readCheckpoint(db, scope, [
      captureKey,
      "state",
    ]);
    const prior = values[0] as Intake | undefined;
    if (prior) {
      if (
        prior.hash !== plan.hash() ||
        prior.begin.length !== frozen.length ||
        !prior.begin.every((byte, index) => byte === frozen[index])
      ) {
        throw new Error("Capture ID already has a different request");
      }
      return prior;
    }
    const rows: [string, unknown][] = [];
    for (const blob of blobs) {
      rows.push(await verifyBlob(plan, blob));
    }
    const receipt = plan.finish(item);
    const intake: Intake = receipt
      ? { status: "local-intake", receipt, hash: plan.hash(), begin: frozen }
      : { status: "queued", hash: plan.hash(), begin: frozen };
    rows.push([captureKey, intake]);
    if ("Local" in destination) {
      rows.push(
        ...localIntakeRows(
          destination.Local,
          item,
          values[1] as Image | undefined,
        ),
      );
    }
    await commitRows(db, scope, {
      expected: generation,
      rows,
      claim: captureKey,
    });
    return intake;
  } finally {
    plan.free();
  }
}

/**
 * Boot the packaged adapter and expose storage grant and transport availability.
 * @returns The open reader database.
 */
export async function bootOffline() {
  const status = document.querySelector<HTMLOutputElement>("#storage-status");
  const button = document.querySelector<HTMLButtonElement>("#keep-storage");
  if (!status || !button) throw new Error("Missing storage controls");
  await initializeStore();
  const db = await openStore("openpaper", () => {
    status.value = "Close the older reader to finish upgrading storage.";
  });
  button.onclick = async () => {
    const capability = await storageCapability(navigator.storage);
    status.value = capability.message;
  };
  await navigator.serviceWorker.register("./sw.js", { type: "module" });
  return db;
}
