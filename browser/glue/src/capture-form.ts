import {
  discardConnectedCapture,
  readPendingCapture,
  sendConnectedCapture,
  stageConnectedCapture,
  type ConnectedCaptureView,
  type ConnectedPendingCapture,
} from "./connected-capture";
import { SessionRejected, type SessionIdentity } from "./session";

type Selection = {
  identity: SessionIdentity;
  current: () => boolean;
  recheck: () => Promise<void>;
  download: HTMLButtonElement;
};

/** Resolve the controls within one clone of the signed-in library template.
 * @param panel - Article entry disclosure in the current library.
 * @returns Controls owned by this view only.
 */
function fields(panel: HTMLDetailsElement) {
  return {
    form: panel.querySelector("form") as HTMLFormElement,
    title: panel.querySelector("#capture-title") as HTMLInputElement,
    url: panel.querySelector("#capture-url") as HTMLInputElement,
    text: panel.querySelector("textarea") as HTMLTextAreaElement,
    submit: panel.querySelector("#capture-submit") as HTMLButtonElement,
    status: panel.querySelector("output") as HTMLOutputElement,
    stop: panel.querySelector("#capture-stop") as HTMLDetailsElement,
    discard: panel.querySelector("#capture-discard") as HTMLButtonElement,
  };
}

type Controls = ReturnType<typeof fields>;

/** Preserve exact draft values while an attempt is outstanding.
 * @param ui - Mounted form.
 * @param pending - Validated article awaiting a receipt, if any.
 * @param busy - Whether a storage or network operation owns the controls.
 */
function display(
  ui: Controls,
  pending: ConnectedPendingCapture | undefined,
  busy: boolean,
) {
  const locked = busy || !!pending;
  ui.title.readOnly = ui.url.readOnly = ui.text.readOnly = locked;
  ui.submit.disabled = busy;
  ui.submit.textContent = pending ? "Retry save" : "Save to library";
  ui.discard.disabled = ui.stop.hidden = !pending || busy;
  ui.stop.open = false;
  if (pending) {
    ui.title.value = pending.title;
    ui.url.value = pending.url ?? "";
    ui.text.value = pending.text;
  }
}

/** Validate user-entered metadata without trimming or reformatting the body.
 * @param ui - Mounted form.
 * @returns Plaintext snapshot for the current signed-in library.
 */
function article(ui: Controls) {
  const title = ui.title.value.trim();
  if (!title) throw Error("Enter a title.");
  const url = ui.url.value.trim();
  return { title, text: ui.text.value, ...(url ? { url } : {}) };
}

/** Distinguish a pending delivery from a form or storage failure.
 * @param error - Error raised while saving or discarding the draft.
 * @param pending - Validated draft, if staging succeeded.
 * @param discard - Whether the user asked to stop retrying.
 * @returns Plaintext status suitable for the live region.
 */
function failure(
  error: unknown,
  pending: ConnectedPendingCapture | undefined,
  discard: boolean,
) {
  if (discard)
    return "Could not remove the pending copy. Reload to check its status.";
  if (pending)
    return "Save not confirmed. Retry this copy to avoid adding the article twice.";
  return error instanceof Error && error.message
    ? error.message
    : "Could not prepare this article. Check your browser storage and try again.";
}

/** Refresh the local article list after the server acknowledgement.
 * @param download - Verified download action for this selection.
 * @returns Message that distinguishes delivery from local availability.
 */
function refresh(download: HTMLButtonElement) {
  if (download.disabled)
    return "Saved to your library. Choose Download articles again when the current download finishes.";
  download.click();
  return "Saved to your library.";
}

/** Reject storage and rendering once the selected library changes.
 * @param selection - Verified identity and the view that owns it.
 * @returns Adapter view tied to the same library and browser grant.
 */
function captureView(selection: Selection): ConnectedCaptureView {
  return {
    identity: selection.identity,
    check() {
      if (!selection.current()) throw Error("Library selection changed.");
    },
  };
}

/** Connect explicit submissions to one durable pending snapshot per account.
 * @param db - Reader database.
 * @param panel - Signed-in article form disclosure.
 * @param selection - Verified session, selection fence and download action.
 */
export async function mountCaptureForm(
  db: IDBDatabase,
  panel: HTMLDetailsElement,
  selection: Selection,
) {
  const { current, recheck, download } = selection;
  const ui = fields(panel);
  const view = captureView(selection);
  let pending: ConnectedPendingCapture | undefined;
  try {
    pending = await readPendingCapture(db, view);
    view.check();
  } catch {
    if (!current()) return;
    panel.hidden = false;
    display(ui, undefined, true);
    ui.status.value = "Could not open pending saves. Reload to try again.";
    return;
  }
  panel.hidden = false;
  panel.open = !!pending;
  if (!pending && ui.text.readOnly) ui.form.reset();
  display(ui, pending, false);
  ui.status.value = pending
    ? "A previous save is waiting for confirmation."
    : "";
  const run = async (discard: boolean) => {
    if (!current() || ui.submit.disabled || (discard && !pending)) return;
    display(ui, pending, true);
    ui.status.value = discard ? "Removing pending copy…" : "Saving…";
    try {
      if (discard && pending) {
        await discardConnectedCapture(db, view, pending.id);
      } else {
        pending ??= await stageConnectedCapture(db, view, article(ui));
        await sendConnectedCapture(db, view, pending.id);
      }
      view.check();
      pending = undefined;
      ui.form.reset();
      ui.status.value = discard ? "Pending copy removed." : refresh(download);
    } catch (error) {
      if (!current()) return;
      if (error instanceof SessionRejected) {
        await recheck();
        return;
      }
      ui.status.value = failure(error, pending, discard);
    } finally {
      if (current()) display(ui, pending, false);
    }
  };
  ui.form.onsubmit = (event) => {
    event.preventDefault();
    return run(false);
  };
  ui.discard.onclick = () => run(true);
}
