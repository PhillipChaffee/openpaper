import { applyEdit, type selectReplica } from "./web";
import {
  confirmed_items,
  valid_replica,
} from "../../../target/browser-store/openpaper_browser";
export { valid_replica };

/**
 * Read a bounded window of item IDs from the selected confirmed checkpoint.
 * @param selected - Result of a validated replica selection.
 * @returns Up to 256 confirmed items in library order.
 */
export function confirmedLibraryItems(
  selected: Awaited<ReturnType<typeof selectReplica>>,
) {
  const state = selected.state as
    { bytes: Uint8Array; revision: bigint; position: number } | undefined;
  return state
    ? confirmed_items(
        JSON.stringify(selected.binding),
        state.revision,
        state.position,
        state.bytes,
      )
    : [];
}

/**
 * Create a folder using the currently bound local replica and original destination.
 * @param db - Reader database.
 * @param selected - Binding and checkpoint from the validated selection.
 * @returns The pending operation identifier after durable commit.
 */
export async function createReplicaFolder(
  db: IDBDatabase,
  selected: Awaited<ReturnType<typeof selectReplica>>,
) {
  const { binding, generation } = selected;
  const operation = "operation:" + crypto.randomUUID();
  await applyEdit(db, {
    library: binding.local,
    expectedGeneration: generation,
    binding,
    command: {
      command: "CreateFolder",
      folder: "folder:" + crypto.randomUUID(),
    },
    identity: {
      destination: binding.remote,
      epoch: binding.epoch,
      incarnation: binding.incarnation,
      device: binding.device,
      sequence: binding.last_sequence + 1,
      operation,
      base: [],
    },
  });
  return operation;
}
