import {
  endpoint,
  identity,
  responses,
  session,
} from "./linked-archive-test-fixture";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const folder = "folder:ab121212-1212-4212-8212-121212121212";
export const other = "folder:ab343434-3434-4434-8434-343434343434";
export const title = "  Library 🧪  ";

/** Wrap the original V1 acknowledgement with a chosen folder.
 * @param body - Canonical capture submission.
 * @param target - Folder acknowledged by the synthetic service.
 * @returns Original UTF-8 bytes including surrounding whitespace.
 */
export async function receipt(body: string, target: string = folder) {
  const { plain } = await responses(body);
  const receipt: unknown = JSON.parse(decoder.decode(plain));
  return encoder.encode(
    " " + JSON.stringify({ filing: "folder", folder: target, receipt }) + "\n",
  );
}

/** Serve only a synthetic signed-in session and V2 folder acknowledgement.
 * @param path - Same-origin endpoint chosen by the receiving reader.
 * @param options - Live request options sent by the receiver.
 * @returns Session or exact wrapped bytes.
 */
export async function folderService(
  path: Parameters<typeof fetch>[0],
  options?: RequestInit,
) {
  if (path === session) return Response.json(identity);
  if (path !== endpoint || typeof options?.body !== "string")
    throw Error("Unexpected path");
  return new Response(await receipt(options.body));
}
