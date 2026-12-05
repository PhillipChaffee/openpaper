import { maxFrameBytes, wire, type Wire } from "../generated/wire";

/**
 * Decodes a bounded V1 frame received by the worker.
 * @param bytes - Original encoded request.
 * @returns The validated frame, or undefined for invalid input.
 */
export function decodeFrame(
  bytes: Uint8Array,
): Wire["WireMessage"] | undefined {
  if (bytes.byteLength > maxFrameBytes) return undefined;
  try {
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    return wire.WireMessage.safeParse(value).data;
  } catch {
    return undefined;
  }
}

/**
 * Forwards binary messages to the core for wire validation.
 * @param payload - Structured clone received on the reader channel.
 * @param receive - Consumer of the original wire bytes.
 */
export function receiveRange(
  payload: unknown,
  receive: (bytes: Uint8Array) => void,
): void {
  if (payload instanceof Uint8Array) {
    receive(payload);
  }
}
