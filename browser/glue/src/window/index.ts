/**
 * Sends the encoded annotation range to the worker without interpreting offsets.
 * @param port - Channel connected to the reader worker.
 * @param bytes - Wire payload produced by the core.
 */
export function sendRange(
  port: Pick<MessagePort, "postMessage">,
  bytes: Uint8Array,
): void {
  port.postMessage(bytes);
}
export { captureSelection } from "../selection";
