export { default as initializeWire } from "../../../../target/wire-browser/openpaper_core.js";
export { decodeFrame } from "../generated/wire";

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
