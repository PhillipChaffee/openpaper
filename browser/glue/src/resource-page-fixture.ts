import { applyResourcePage, prepareResourcePoll } from "./resources";

const id = "550e8400-e29b-41d4-a716-446655440000";
export const binding = {
  local: "library:" + id,
  remote: {
    server: "server:" + id,
    account: "account:" + id,
    library: "library:" + id,
  },
  device: "device:" + id,
  epoch: "incarnation:" + id,
  incarnation: "incarnation:" + id,
  last_sequence: 0,
};
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const hexRadix = 16;
const hexDigitsPerByte = 2;
const uuidSuffixLength = 12;

/** Construct a confirmed outcome with the canonical command hash used by the verifier.
 * @param position - Typed change position in the selected stream.
 * @param effect - Accepted typed library command.
 * @param feedPosition - Resource stream position, including any preceding captures.
 * @returns A synthetic accepted resource event.
 */
export async function change(
  position: number,
  effect: object,
  feedPosition = position + 1,
) {
  const digest = await crypto.subtle.digest("SHA-256", encode(effect));
  const payload_hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(hexRadix).padStart(hexDigitsPerByte, "0"),
  ).join("");
  return {
    position: feedPosition,
    action: "typed",
    record: {
      position,
      effect,
      versions: [],
      outcome: {
        operation: `operation:550e8400-e29b-41d4-a716-${String(position).padStart(uuidSuffixLength, "0")}`,
        payload_hash,
        result: "Accepted",
      },
    },
  };
}

/** Publish one verified resource page via the normal V2 checkpoint entry point.
 * @param db - Synthetic reader's open database.
 * @param cursor - New continuation after the supplied events.
 * @param events - Ordered resource events from one selected stream.
 */
export async function publish(
  db: IDBDatabase,
  cursor: string,
  events: { position: number; [key: string]: unknown }[],
) {
  const start = (events[0]?.position ?? 1) - 1;
  const poll = await prepareResourcePoll(db, binding);
  await applyResourcePage(db, {
    ...poll,
    frame: encode({
      version: 2,
      destination: binding.remote,
      epoch: binding.epoch,
      stream: "lifecycle-stream",
      start,
      high_water: start + events.length,
      cursor,
      events,
    }),
  });
}
