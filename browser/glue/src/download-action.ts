import type { ManualTagLookup } from "./article-library-panels";
import { downloadArticles } from "./article-download";
import type { showArticles } from "./articles";
import type { Binding } from "./confirmed";
import { csrfFor, SessionRejected, type SessionIdentity } from "./session";
import type { FavoriteControls } from "./favorite-controls";
import { mountAutomaticDownloads } from "./automatic-downloads";
import { mountCaptureForm } from "./capture-form";
import { mountReceiver } from "./reader-receiver";
import { readerChoiceSource } from "./reader-folder-source";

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
  favorites?: FavoriteControls | undefined;
  positions?: { sync: () => void } | undefined;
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
 * @param manual - Original click and its verified label lookup eligibility.
 */
async function repaint(
  download: HTMLButtonElement,
  selection: Selection,
  manual?: ManualTagLookup,
) {
  const mounted = () => selection.current() && download.isConnected;
  if (!mounted()) return;
  try {
    const refresh = await selection.reader();
    if (mounted()) await refresh(manual);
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

/** Show whether the verified download reached the snapshot boundary.
 * @param controls - Scoped download notices.
 * @param complete - Whether all available pages were received.
 */
function reportProgress(controls: DownloadControls, complete: boolean) {
  report(
    controls,
    complete
      ? "Available articles downloaded."
      : "Download paused at its page limit. Download again to continue.",
    complete ? "" : "Download paused. Download again in Settings.",
  );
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
  return async (signal?: AbortSignal, manual?: ManualTagLookup) => {
    if (download.disabled) return false;
    download.disabled = true;
    if (!signal) downloadStatus.value = "Downloading articles…";
    let downloaded: boolean | undefined;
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
      downloaded = complete;
      reportProgress(controls, complete);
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
      if (downloaded !== undefined && active()) {
        selection.favorites?.sync();
        selection.positions?.sync();
      }
      await repaint(
        download,
        selection,
        manual && {
          ...manual,
          allowOffline: downloaded === true && manual.allowOffline,
        },
      );
    }
  };
}

/** Bind the connectivity exception to a single download button click.
 * @param run - Shared download with an independent fence for the label lookup.
 * @returns Click handler and registration for the mounted reader.
 */
function manualDownload(run: ReturnType<typeof downloadAction>) {
  let capture = (signal: AbortSignal): ManualTagLookup => ({
    signal,
    current: () => false,
    allowOffline: false,
  });
  const click = async () => {
    const lookup = new AbortController();
    const retire = () => {
      lookup.abort();
    };
    window.addEventListener("offline", retire, { signal: lookup.signal });
    try {
      return await run(undefined, capture(lookup.signal));
    } finally {
      retire();
    }
  };
  return {
    click,
    bindDownload: (next: typeof capture) => {
      capture = next;
    },
  };
}

/**
 * Connect an explicit download to the independently selected device and visible view.
 * @param db - Authoritative reader database.
 * @param controls - Download button and status display.
 * @param selection - Verified device, binding, and the view-owned liveness fence.
 * @param selection.identity - Session identity available for revalidation.
 * @param selection.binding - Current selected browser replica.
 * @param selection.current - Whether the selected view still owns its controls.
 * @param selection.reader - Access to this selection’s in-place reader refresh callback.
 * @param selection.refresh - Reconcile local authoring and outbox status.
 * @param selection.recheck - Session reconciliation after an explicit server rejection.
 * @param selection.favorites - Optional independent Favorites pass after a successful article download.
 * @param selection.positions - Optional position pass after refreshing confirmed articles.
 * @returns Article update callbacks only for a verified device.
 */
export function enableDownload(
  db: IDBDatabase,
  controls: DownloadControls & {
    capture?: HTMLDetailsElement | null;
    receiver?: HTMLElement | null;
    automatic?: HTMLInputElement | null;
  },
  selection: {
    identity: SessionIdentity;
    binding: Binding;
    current: () => boolean;
    reader: () => ReturnType<typeof showArticles>;
    refresh: () => Promise<void>;
    recheck: () => Promise<void>;
    favorites?: FavoriteControls | undefined;
    positions?: { sync: () => void } | undefined;
  },
) {
  const { download } = controls;
  const { identity, current, recheck } = selection;
  const csrf = csrfFor(identity);
  if (!csrf) return;
  const active = () =>
    current() && download.isConnected && csrfFor(identity) === csrf;
  const view = { identity, current: active, recheck, download };
  if (controls.capture) void mountCaptureForm(db, controls.capture, view);
  if (controls.receiver)
    mountReceiver(controls.receiver, {
      ...view,
      folders: readerChoiceSource(db, selection, "Folder"),
      tags: readerChoiceSource(db, selection, "Tag"),
    });
  download.disabled = false;
  const run = downloadAction(db, controls, { ...selection, active });
  const { click, bindDownload } = manualDownload(run);
  download.onclick = click;
  if (controls.automatic)
    mountAutomaticDownloads(controls.automatic, {
      identity,
      current: active,
      run,
    });
  return {
    identity,
    binding: selection.binding,
    active,
    recheck,
    refresh: selection.refresh,
    download: run,
    bindDownload,
  };
}
