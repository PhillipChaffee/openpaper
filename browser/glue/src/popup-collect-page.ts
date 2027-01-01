import { api } from "./client";
import { readActivePage, readerHelp } from "./extension-page";
import { requireCaptureConsent, requireNormalTab } from "./capture-consent";

/** Read only the active page using its temporary toolbar-granted access.
 * @param readerTab - Destination tab excluded from its own source capture.
 * @returns Isolated page snapshot and selections.
 */
export async function collectPage(readerTab?: number) {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  const unavailable =
    "Page unavailable. Use Save URL for an HTTP or HTTPS address.";
  if (tab?.id === undefined) throw new Error(unavailable);
  requireNormalTab(tab);
  if (tab.id === readerTab)
    throw Error("Open an article in another tab to send it to this reader.");
  if (readerTab !== undefined) await requireCaptureConsent(api, "reader");
  const [frame] = await api.scripting
    .executeScript({
      target: { tabId: tab.id },
      func: readActivePage,
    })
    .catch((error: unknown) => {
      if (
        /missing host permission|cannot access contents of/i.test(
          String((error as { message?: unknown } | null | undefined)?.message),
        )
      )
        throw new Error(
          "Page access is unavailable. Open Openpaper from the toolbar on this page and try again, or enter its address and choose Save URL.",
        );
      throw error;
    });
  if (!frame?.result) throw new Error(unavailable);
  if (frame.result === "reader") throw Error(readerHelp);
  return frame.result;
}
