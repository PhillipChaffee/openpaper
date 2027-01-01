import { api } from "./client";
import { LinkedReplyTimeout } from "./connected-delivery";
import { requireCaptureConsent, requireNormalTab } from "./capture-consent";
import { verifiedIdentity, type SessionIdentity } from "./session";
import { commitRows, readCheckpoint } from "./storage";

type Address = {
  tabId: number;
  documentId?: string;
  origin: string;
  marker: string;
};
export type ReaderLink = Address & { identity: SessionIdentity; nonce: string };
const scope = ["extension-reader-link"];
const missing =
  "Open your signed-in reader, allow extension saves in that tab and link it here.";
const replaced = "The reader changed. Link the reader again before sending.";
const invalid = "Invalid reader invitation.";
const maxMarker = 1024;

/** Inspect only the visible link invitation in the active top-level document.
 * This function runs in the extension's isolated world with no outer bindings.
 * @returns Independently observed origin and the public invitation, if enabled.
 */
function probeReader() {
  return {
    origin: location.origin,
    marker:
      document.getElementById("extension-receiver")?.dataset[
        "openpaperReceiver"
      ],
  };
}

/** Check the stored invitation in its linked document without sending page text.
 * @param link - Previously verified tab, optional document ID and reader invitation.
 * @returns Whether the linked reader still exposes the exact opt-in.
 */
export async function readerInvitationMatches(link: ReaderLink) {
  const { tabId, documentId, origin, marker } = link;
  try {
    const [frame] = await api.scripting.executeScript({
      target: { tabId, ...(documentId ? { documentIds: [documentId] } : {}) },
      func: probeReader,
    });
    return (
      frame?.result?.origin === origin &&
      frame.result.marker === marker &&
      (!documentId || frame.documentId === documentId)
    );
  } catch {
    return false;
  }
}

/** Accept exact, secure origins and explicit loopback development readers.
 * @param origin - Origin observed by the injected script.
 * @returns Whether page text may be delivered to this origin.
 */
function trustedOrigin(origin: string) {
  const url = new URL(origin);
  return (
    url.origin === origin &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  );
}

/** Check both freshly observed and stored invitations before using them.
 * @param address - Location, document ID and page-published metadata.
 * @returns Canonical link without any other session fields or page-provided extra data.
 */
function verify(address: Address): ReaderLink {
  const { tabId, documentId, origin, marker } = address;
  if (
    !Number.isSafeInteger(tabId) ||
    tabId < 0 ||
    (documentId !== undefined &&
      (typeof documentId !== "string" || !documentId)) ||
    typeof marker !== "string" ||
    marker.length > maxMarker ||
    !trustedOrigin(origin)
  )
    throw Error(invalid);
  const data = JSON.parse(marker) as { nonce: unknown; identity: unknown };
  const identity = verifiedIdentity(data.identity);
  const { nonce } = data;
  if (
    typeof nonce !== "string" ||
    !/^[0-9a-f-]{36}$/u.test(nonce) ||
    JSON.stringify({ nonce, identity }) !== marker
  )
    throw Error(invalid);
  return {
    tabId,
    ...(documentId ? { documentId } : {}),
    origin,
    marker,
    identity,
    nonce,
  };
}

/** Ask for the enabled invitation in the tab selected by the toolbar gesture.
 * @returns Current invitation, with a document identifier where supported.
 */
export async function inspectReader() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) throw Error(missing);
  requireNormalTab(tab);
  const [frame] = await api.scripting.executeScript({
    target: { tabId: tab.id },
    func: probeReader,
  });
  if (!frame?.result?.marker) throw Error(missing);
  const { origin, marker } = frame.result;
  return verify({
    tabId: tab.id,
    origin,
    marker,
    ...(frame.documentId ? { documentId: frame.documentId } : {}),
  });
}

/** Read the current popup link with the generation that owns it.
 * @param db - Extension database for this browser profile.
 * @returns A usable link or a disconnected state, and the generation for guarded updates.
 */
export async function readerSetting(db: IDBDatabase) {
  const { generation, values } = await readCheckpoint(db, scope, ["target"]);
  const raw = values[0] as Address | null | undefined;
  return { generation, link: raw ? verify(raw) : undefined };
}

/** Store or clear only the public tab address after an explicit user action.
 * @param db - Extension database.
 * @param generation - Version shown by this popup.
 * @param link - New invitation, or null to disconnect.
 */
export async function setReaderLink(
  db: IDBDatabase,
  generation: number,
  link: ReaderLink | null,
) {
  await commitRows(db, scope, {
    expected: generation,
    rows: [["target", link ? verify(link) : null]],
  });
}

/** Send a string-only DOM event within the explicitly linked reader document.
 * The extension never reads the reader's session store or any response headers.
 * @param link - Independently captured origin and invitation.
 * @param body - Frozen request, already verified before leaving the extension.
 * @returns Receipt text, an empty rejection or the isolated timer’s timeout signal.
 */
function deliverToFrame(link: Address, body: string) {
  const panelId = "extension-receiver";
  const panel = document.getElementById(panelId);
  const current = () =>
    location.origin === link.origin &&
    document.getElementById(panelId) === panel &&
    panel?.dataset["openpaperReceiver"] === link.marker;
  if (!panel || !current()) return "";
  const ticket = crypto.randomUUID();
  const { nonce } = JSON.parse(link.marker) as { nonce: string };
  return new Promise<string | { timedOut: true }>((resolve) => {
    const response = "openpaper-receipt-" + ticket;
    const timeoutMs = 20_000;
    const done = (event?: Event) => {
      clearTimeout(timer);
      panel.removeEventListener(response, done);
      if (!event) {
        resolve(current() ? { timedOut: true } : "");
        return;
      }
      const value: unknown = (event as CustomEvent<unknown>).detail;
      resolve(typeof value === "string" ? value : "");
    };
    const timer = setTimeout(done, timeoutMs);
    panel.addEventListener(response, done);
    panel.dispatchEvent(
      new CustomEvent("openpaper-capture-v1", {
        detail: JSON.stringify({ nonce, ticket, body }),
      }),
    );
  });
}

/** Recheck the same tab and document before passing any text across the boundary.
 * @param link - Explicitly linked reader.
 * @param body - Validated, frozen request body for its destination.
 * @returns Raw receipt for independent verification in the extension.
 */
export async function deliverToReader(link: ReaderLink, body: string) {
  const { tabId, documentId, origin, marker } = link;
  const target = {
    tabId,
    ...(documentId ? { documentIds: [documentId] } : {}),
  };
  const [preflight] = await api.scripting.executeScript({
    target,
    func: probeReader,
  });
  if (
    preflight?.result?.origin !== origin ||
    preflight.result.marker !== marker
  )
    throw Error(replaced);
  await requireCaptureConsent(api, "reader");
  const [answer] = await api.scripting.executeScript({
    target,
    func: deliverToFrame,
    args: [link, body],
  });
  const result: unknown = answer?.result;
  const missingReply = "No receipt from the reader.";
  if (
    result &&
    typeof result === "object" &&
    "timedOut" in result &&
    result.timedOut === true
  )
    throw new LinkedReplyTimeout(missingReply);
  if (!result || typeof result !== "string") throw Error(missingReply);
  return new TextEncoder().encode(result);
}
