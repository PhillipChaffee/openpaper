/// <reference lib="dom" />
import { CapturePlan } from "../../../target/browser-store/openpaper_browser";
import type { Wire } from "./generated/wire";
import type { Draft } from "./extension-capture";

const timeoutMs = 5000;
type Reply = null | {
  version?: string;
  status?: string;
  payload?: { Receipt?: Wire["CaptureReceiptV1"] };
};
type Listener<T> = {
  addListener(fn: (value: T) => void): void;
  removeListener(fn: (value: T) => void): void;
};
export interface NativePort {
  onMessage: Listener<Reply>;
  onDisconnect: Listener<unknown>;
  postMessage(frame: unknown): void;
  disconnect(): void;
  error?: { message: string };
}

/** Await one reply and release the port listeners on every outcome.
 * @param port - Connected host port.
 * @param frame - One V1 frame.
 * @returns The host response.
 */
function exchange(port: NativePort, frame: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer);
      port.onMessage.removeListener(message);
      port.onDisconnect.removeListener(disconnect);
    };
    const message = (response: Reply) => {
      clean();
      resolve(response);
    };
    const disconnect = () => {
      clean();
      reject(new Error(port.error?.message ?? "Desktop host disconnected"));
    };
    const timer = setTimeout(() => {
      clean();
      reject(new Error("Desktop host timed out"));
    }, timeoutMs);
    port.onMessage.addListener(message);
    port.onDisconnect.addListener(disconnect);
    try {
      port.postMessage(frame);
    } catch (error) {
      clean();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Check the host's intermediate protocol status.
 * @param reply - Host response.
 * @param allowed - Expected statuses for this step.
 */
function check(reply: Reply, ...allowed: string[]) {
  if (
    reply?.version !== "v1" ||
    !allowed.some((status) => status === reply.status)
  )
    throw new Error("Desktop host: " + (reply?.status ?? "invalid response"));
}

const frameFor = (operation: Wire["CaptureMessageV1"]) => ({
  version: "v1",
  payload: { Capture: operation },
});

/** Send bounded chunks on the port that accepted Begin.
 * @param send - Current permission-checked exchange.
 * @param manifest - Frozen descriptor list.
 * @param blobs - Durable sender bytes.
 * @returns The commit response.
 */
async function transfer(
  send: (frame: unknown) => Promise<Reply>,
  manifest: Wire["CaptureEnvelopeV1"],
  blobs: Blob[],
) {
  const descriptors = [
    ...new Map(
      [manifest.payload, ...manifest.attachments].map((d) => [d.blob, d]),
    ).values(),
  ];
  for (const [i, blob] of blobs.entries()) {
    const descriptor = descriptors[i];
    if (!descriptor || descriptor.length !== blob.size)
      throw new Error("Damaged desktop capture attachment");
    for (let offset = 0; offset < blob.size; offset += descriptor.chunk_size) {
      const bytes = new Uint8Array(
        await blob.slice(offset, offset + descriptor.chunk_size).arrayBuffer(),
      );
      check(
        await send(
          frameFor({
            Chunk: {
              capture: manifest.capture,
              blob: descriptor.blob,
              index: offset / descriptor.chunk_size,
              bytes: Array.from(bytes),
            },
          }),
        ),
        "pending",
      );
    }
  }
  return send(frameFor({ Commit: manifest.capture }));
}

/** Resume the frozen capture on a fresh, registered native host connection.
 * @param draft - Durable request and attachments.
 * @param port - Fresh port to the registered host.
 * @param guard - Fresh permission check before every outbound frame.
 * @returns A validated named receipt.
 */
export async function sendNative(
  draft: Draft,
  port: NativePort,
  guard?: () => Promise<void>,
) {
  const send = async (frame: unknown) => {
    if (guard) await guard();
    return exchange(port, frame);
  };
  try {
    const original = JSON.parse(new TextDecoder().decode(draft.begin)) as {
      payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } };
    };
    const manifest = original.payload.Capture.Begin;
    let reply = await send(frameFor({ Status: manifest.capture }));
    if (!reply?.payload?.Receipt) {
      check(reply, "unknown", "pending");
      reply = await send(original);
      if (!reply?.payload?.Receipt) {
        check(reply, "pending");
        reply = await transfer(send, manifest, draft.blobs);
      }
    }
    if (!reply?.payload?.Receipt)
      throw new Error("Desktop host: " + (reply?.status ?? "missing receipt"));
    const bytes = new TextEncoder().encode(JSON.stringify(reply));
    const plan = new CapturePlan(
      draft.begin,
      JSON.stringify(draft.destination),
    );
    try {
      plan.verify_receipt(bytes);
      return bytes;
    } finally {
      plan.free();
    }
  } finally {
    port.disconnect();
  }
}
