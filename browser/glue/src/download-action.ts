import { downloadArticles } from "./article-download";
import type { showArticles } from "./articles";
import type { Binding } from "./confirmed";
import { SessionRejected, type SessionIdentity } from "./session";

type DownloadControls = {
  download: HTMLButtonElement;
  downloadStatus: HTMLOutputElement;
  downloadNotice?: HTMLElement | null;
};

type Selection = {
  binding: Binding;
  identity: SessionIdentity;
  reader: () => ReturnType<typeof showArticles>;
  current: () => boolean;
  active: () => boolean;
  recheck: () => Promise<void>;
};

/**
 * Describe a failed feed without interpreting untrusted server output.
 * @param error - Transport, verification or session exception.
 * @returns Human-readable reason for a stopped download.
 */
function downloadReason(error: unknown) {
  if (error instanceof TypeError) return "Could not contact the server.";
  if (error instanceof Error && error.message) return error.message;
  return "The feed or saved checkpoint could not be verified or is unsupported.";
}

/** Refresh only the retained reader and let a failed repaint leave the button usable.
 * @param download - Manual control shared with the automatic check.
 * @param selection - Original view and its independently verified selection.
 */
async function repaint(download: HTMLButtonElement, selection: Selection) {
  const mounted = () => selection.current() && download.isConnected;
  if (!mounted()) return;
  try {
    const refresh = await selection.reader();
    if (mounted()) await refresh();
  } finally {
    if (selection.current()) download.disabled = false;
  }
}

/** Retain the complete download status and mirror actionable states in the library.
 * @param controls - Current selection's settings and library notice.
 * @param message - Detailed status, available through the live settings output.
 * @param notice - Compact visual guidance for a paused or stopped download.
 */
function report(controls: DownloadControls, message: string, notice = "") {
  if (controls.downloadStatus.value !== message)
    controls.downloadStatus.value = message;
  if (controls.downloadNotice) controls.downloadNotice.textContent = notice;
}

/** Share the session and busy checks between manual and automatic downloads.
 * @param db - Authoritative browser store.
 * @param controls - Stable controls for this reader selection.
 * @param selection - Current view and verifier-owned device binding.
 * @returns A download action returning true only at the verified snapshot boundary.
 */
export function downloadAction(
  db: IDBDatabase,
  controls: DownloadControls,
  selection: Selection,
) {
  const { download, downloadStatus } = controls;
  const { binding, identity, current, active, recheck } = selection;
  return async (signal?: AbortSignal) => {
    if (download.disabled) return false;
    download.disabled = true;
    if (!signal) downloadStatus.value = "Downloading articles…";
    const check = () => {
      signal?.throwIfAborted();
      if (!active()) throw Error("Library selection changed.");
    };
    try {
      check();
      const request = {
        binding,
        identity,
        check,
        ...(signal ? { signal } : {}),
      };
      const complete = await downloadArticles(db, request);
      check();
      const message = complete
        ? "Available articles downloaded."
        : "Download paused at its page limit. Download again to continue.";
      report(
        controls,
        message,
        complete ? "" : "Download paused. Download again in Settings.",
      );
      return complete;
    } catch (error) {
      if (signal?.aborted) return false;
      if (error instanceof SessionRejected && active()) {
        await recheck();
        return false;
      }
      if (current()) {
        report(
          controls,
          `Download stopped. Saved articles are retained. ${downloadReason(error)}`,
          "Download stopped. Check Library settings.",
        );
      }
      return false;
    } finally {
      await repaint(download, selection);
    }
  };
}
