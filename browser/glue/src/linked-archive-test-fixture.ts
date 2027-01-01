import type { Wire } from "./generated/wire";

const hex = 16;
const byteDigits = 2;
export const uuid = "12121212-1212-4212-8212-121212121212";
export const identity = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};
export const reader = { identity, check: () => {} };
export const linked = { ...reader, linkedOrigin: "https://reader.example" };
export const scope = [
  "linked-connected-plaintext",
  linked.linkedOrigin,
  identity.server,
  identity.account,
  identity.library,
  identity.epoch,
];
export const url = "https://source.example/page";
export const source = {
  text: "Café",
  title: "Read",
  url: url + "?private#secret",
};
export const item = "item:" + uuid;
export const filing = "archive";
export const session = "/v1/session";
export const endpoint = "/v2/captures";
const encode = new TextEncoder();
export type Envelope = { epoch: string; frame: string; data: string };
type Begin = { payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } } };

/** Bind a synthetic acknowledgement to the exact delivered Begin.
 * @param body - Canonical linked request.
 * @returns Both forms of acknowledgement for the same snapshot.
 */
export async function responses(body: string) {
  const { frame } = JSON.parse(body) as Envelope;
  const { capture, destination } = (JSON.parse(frame) as Begin).payload.Capture
    .Begin;
  const hash = await crypto.subtle.digest("SHA-256", encode.encode(frame));
  const payload_hash = [...new Uint8Array(hash)]
    .map((b) => b.toString(hex).padStart(byteDigits, "0"))
    .join("");
  const receipt = {
    version: "v1",
    payload: {
      Receipt: { version: "v1", destination, capture, item, payload_hash },
    },
  };
  return {
    plain: encode.encode(JSON.stringify(receipt)),
    archive: encode.encode(" " + JSON.stringify({ filing, receipt }) + "\n"),
  };
}

/** Simulate only the signed-in session and the archive endpoint.
 * @param path - Same-origin route chosen by the receiver.
 * @param options - Authenticated capture request.
 * @returns Signed-in identity or original wrapped acknowledgement.
 */
export async function service(
  path: Parameters<typeof fetch>[0],
  options?: RequestInit,
) {
  if (path === session) return Response.json(identity);
  if (path !== endpoint || typeof options?.body !== "string")
    throw Error("Unexpected request");
  return new Response((await responses(options.body)).archive);
}

/** Simulate a linked page responding to the actual isolated delivery function.
 * @param mode - Silent timeout, empty rejection, forged timer object or replacement while waiting.
 * @returns Synthetic link and single receiver element.
 */
export function readerFrame(mode: string) {
  const marker = JSON.stringify({ nonce: uuid, identity });
  const link = {
    tabId: 1,
    origin: linked.linkedOrigin,
    marker,
    nonce: uuid,
    identity,
  };
  const panel = Object.assign(new EventTarget(), {
    dataset: { openpaperReceiver: marker },
  });
  panel.addEventListener("openpaper-capture-v1", (event) => {
    if (mode === "silent") return;
    if (mode === "replaced") {
      panel.dataset.openpaperReceiver = "";
      return;
    }
    const { ticket } = JSON.parse((event as CustomEvent<string>).detail) as {
      ticket: string;
    };
    const detail = mode === "empty" ? "" : { timedOut: true };
    panel.dispatchEvent(
      new CustomEvent("openpaper-receipt-" + ticket, { detail }),
    );
  });
  return { link, panel };
}
