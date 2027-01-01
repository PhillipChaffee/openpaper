/// <reference lib="dom" />

export type CapturePermission = {
  permissions?: string[];
  data_collection?: string[];
};
type ConsentApi = {
  permissions: {
    request(permission: CapturePermission): Promise<boolean>;
    getAll(): Promise<CapturePermission>;
  };
};
type Destination = "reader" | "desktop";
const dataTypes = ["browsingActivity", "websiteContent"];
const sharingDenied =
  "Firefox data sharing permission is required to send page content and addresses. ";
export const nativePermission = { permissions: ["nativeMessaging"] };

export class CaptureConsentError extends Error {}

/** Explain the choice available at the current external destination.
 * @param destination - Reader or desktop receiving the capture.
 * @returns Actionable consent failure for the popup or outbox.
 */
function consentDenied(destination: Destination) {
  return new CaptureConsentError(
    sharingDenied +
      (destination === "desktop"
        ? "Grant data sharing and native host access to save to the desktop. Local extension saves do not require these permissions."
        : "Choose the same action again to grant it."),
  );
}

/** Distinguish the actual extension origin from other browsers and loopback tests.
 * @returns Whether the Firefox-specific permission must be enforced.
 */
export function usesFirefoxConsent() {
  return (
    (globalThis as Partial<typeof globalThis>).location?.protocol ===
    "moz-extension:"
  );
}

/** Verify the current grant immediately before data leaves the extension.
 * @param api - Browser's permissions API.
 * @param destination - External recipient requiring one or both permission types.
 */
export async function requireCaptureConsent(
  api: ConsentApi,
  destination: Destination,
) {
  if (!usesFirefoxConsent()) return;
  let granted: CapturePermission;
  try {
    granted = await api.permissions.getAll();
  } catch {
    throw consentDenied(destination);
  }
  if (
    !dataTypes.every((type) => granted.data_collection?.includes(type)) ||
    (destination === "desktop" &&
      !granted.permissions?.includes("nativeMessaging"))
  )
    throw consentDenied(destination);
}

/** Request Firefox sharing and any needed desktop permission in the click handler.
 * @param api - Browser's permissions API.
 * @param destination - Explicit reader send or desktop capture.
 * @returns Native permission outcome in Chrome, or verified Firefox opt-in.
 */
export async function requestCaptureConsent(
  api: ConsentApi,
  destination: Destination,
) {
  if (!usesFirefoxConsent())
    return destination === "reader"
      ? true
      : api.permissions.request(nativePermission);
  const permission = {
    ...(destination === "desktop" ? nativePermission : {}),
    data_collection: dataTypes,
  };
  if (!(await api.permissions.request(permission)))
    throw consentDenied(destination);
  await requireCaptureConsent(api, destination);
  return true;
}

/** Exclude private browsing documents before any page content is read or stored.
 * @param tab - Browser-reported active tab metadata.
 * @param tab.incognito - Whether the browser marks this document as private.
 */
export function requireNormalTab(tab: { incognito?: boolean }) {
  if (tab.incognito)
    throw new Error("Openpaper cannot save from private browsing.");
}
