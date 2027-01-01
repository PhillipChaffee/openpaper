/// <reference lib="dom" />

import {
  commitRows,
  openStore,
  readCheckpoint,
  storageCapability,
} from "./storage";
import { verifyBlob, replayCapture, type Intake } from "./capture-integrity";
import initializeStore, {
  CapturePlan,
  prepare_edit,
  prepare_page,
} from "../../../target/browser-store/openpaper_browser";
import { confirmedScope, type Binding } from "./confirmed";
import type { Wire } from "./generated/wire";

export { initializeStore, storageCapability };

type Mutation = Wire["MutationEnvelopeV1"];
const initialRevision = 0n;
type Image = { revision: bigint; bytes: Uint8Array };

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
    generation,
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
  return { binding, pending, state, cursor, generation };
}

type EditRequest = {
  library: string;
  binding: Binding | null;
  command: Mutation["command"];
  identity: Mutation["identity"] | null;
  expectedGeneration?: number;
};

/**
 * Apply a command against the caller-selected library and replica binding.
 * @param db - Open authoritative database.
 * @param request - Inputs for the proposed transition.
 * @param request.library - Local library selected by the caller.
 * @param request.binding - Replica configuration at the selected checkpoint.
 * @param request.command - Validated library operation.
 * @param request.identity - Connected operation identity when bound.
 * @param request.expectedGeneration - Prior selected checkpoint for UI actions.
 * @returns Persisted revision and retry status.
 */
export async function applyEdit(db: IDBDatabase, request: EditRequest) {
  const { library, binding, command, identity, expectedGeneration } =
    structuredClone(request);
  const scope = ["library", library];
  const receiptKey = "receipt/" + (identity?.operation ?? "");
  const { generation, values } = await readCheckpoint(db, scope, [
    "state",
    receiptKey,
  ]);
  if (expectedGeneration !== undefined && expectedGeneration !== generation)
    throw new Error("Selected replica changed; select it again.");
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
  const state = values[0] as
    (Image & { position: number; highWater?: number }) | undefined;
  const page = prepare_page(
    JSON.stringify(binding),
    state?.revision ?? initialRevision,
    state?.position ?? 0,
    state?.bytes ?? new Uint8Array(),
    frame,
  );
  try {
    if (
      state?.highWater !== undefined &&
      state.position < state.highWater &&
      page.high_water !== state.highWater
    ) {
      throw new Error("Change snapshot boundary changed");
    }
    return await commitRows(db, scope, {
      expected: generation,
      rows: [
        ["cursor", page.cursor],
        [
          "state",
          {
            revision: page.revision,
            position: page.position,
            highWater: page.high_water,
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

type CaptureRequest = {
  destination: Destination;
  begin: Uint8Array;
  item: string;
  blobs: readonly Blob[];
  expectedCapture?: string;
};

/**
 * Commit verified source blobs and the local intake or connected queue record together.
 * @param db - Open authoritative database.
 * @param request - Inputs for the proposed transition.
 * @param request.destination - Destination selected at capture time.
 * @param request.begin - Original encoded capture manifest.
 * @param request.item - Item identity for local intake.
 * @param request.blobs - Immutable source materials.
 * @param request.expectedCapture - Capture ID selected from the extension outbox.
 * @returns Durable intake record for this capture.
 * @throws UnboundCaptureError when a legacy local capture lacks a verifiable
 * item binding or matching original extension draft.
 */
export async function capture(db: IDBDatabase, request: CaptureRequest) {
  const destination = structuredClone(request.destination);
  const blobs = structuredClone(request.blobs);
  const item = request.item;
  const frozen = new Uint8Array(request.begin);
  const plan = new CapturePlan(frozen, JSON.stringify(destination));
  try {
    const id = plan.capture();
    if (request.expectedCapture !== undefined && request.expectedCapture !== id)
      throw new Error("Capture ID does not match its outbox key");
    const scope = captureScope(destination);
    const captureKey = "capture/" + id;
    const itemKey = "local-item/" + id;
    const blobKeys = plan.pending_blobs().map((id) => "blob/" + id);
    const keys = [captureKey, "state", itemKey, ...blobKeys];
    const { generation, values } = await readCheckpoint(db, scope, keys);
    const prior = values[0] as Intake | undefined;
    if (prior !== undefined) {
      const [, , committedItem, ...stored] = values;
      await replayCapture(db, plan, {
        prior,
        destination,
        retry: { frozen, committedItem, blobKeys, stored },
        publication: { scope, generation, itemKey },
      });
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
      const state = values[1] as Image | undefined;
      rows.push(
        [itemKey, item],
        ...localIntakeRows(destination.Local, item, state),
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
  const serviceWorker = navigator.serviceWorker;
  const register = async () =>
    serviceWorker.register("./sw.js", { type: "module" });
  if (serviceWorker.controller) {
    // Controlled reloads can open the library while an update check is pending or unavailable.
    void register().catch(() => {});
  } else {
    await register();
  }
  return db;
}

export {
  applyResourcePage,
  listResourceSummaries,
  prepareResourcePoll,
  readResources,
} from "./resources";
