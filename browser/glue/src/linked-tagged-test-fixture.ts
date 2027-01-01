import {
  stageConnectedCapture,
  receiveLinkedCapture,
} from "./connected-capture";
import { captureTagSelection } from "./connected-capture-tags";
import {
  linked,
  reader,
  responses,
  source,
} from "./linked-archive-test-fixture";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const first = "tag:01111111-1111-4111-8111-111111111111";
export const last = "tag:ff111111-1111-4111-8111-111111111111";
export const { filing, tagTitles } = captureTagSelection([
  { id: last, title: " Second " },
  { id: first, title: "First 📚" },
]);
export const other = captureTagSelection([{ id: first, title: "Only" }]).filing;
/** Freeze one synthetic tagged snapshot in the linked queue.
 * @param db - Extension profile database.
 * @returns Durable selection with its original proof.
 */
export function stage(db: IDBDatabase) {
  return stageConnectedCapture(db, linked, source, filing, tagTitles);
}

/** Wrap a synthetic V1 receipt in the V2 tagged acknowledgement.
 * @param body - Canonical request supplied to the fake service.
 * @param tags - Exact tag list to confirm.
 * @returns Original wrapped bytes, allowing insignificant whitespace.
 */
export async function taggedReceipt(
  body: string,
  tags: string[] = [first, last],
) {
  const receipt: unknown = JSON.parse(
    decoder.decode((await responses(body)).plain),
  );
  return encoder.encode(
    " " + JSON.stringify({ filing: "inbox", tags, receipt }) + "\n",
  );
}

/** Send a canonical request through both independent verifiers.
 * @param body - Frozen extension request.
 * @returns Reader's verified acknowledgement.
 */
export function receive(body: string) {
  return receiveLinkedCapture(reader, body);
}
