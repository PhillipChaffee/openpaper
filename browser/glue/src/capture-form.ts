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
    review: panel.querySelector("#capture-review") as HTMLAnchorElement,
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

/** Reconcile a failed operation with the latest durable copy. Keep unsent
 * input in place if a different tab staged its article first.
 * @param db - Reader database.
 * @param view - Original selection fence.
 * @param attempt - Controls, selected draft and failure explanation.
 * @param attempt.ui - Mounted form.
 * @param attempt.pending - The copy selected at the time of the attempt.
 * @param attempt.message - Explanation if the selected copy has not changed.
 * @returns The copy this form may offer to retry, if any.
 */
async function reconcileFailure(
  db: IDBDatabase,
  view: ReturnType<typeof captureView>,
  attempt: {
    ui: Controls;
    pending: ConnectedPendingCapture | undefined;
    message: string;
  },
) {
  const { ui, pending, message } = attempt;
  let latest;
  try {
    latest = await readPendingCapture(db, view);
    view.check();
  } catch {
    if (view.current())
      ui.status.value = "Could not check pending saves. Reload to try again.";
    return pending;
  }
  if (pending?.id === latest?.id) {
    ui.status.value = message;
    return pending;
  }
  if (!pending) {
    ui.status.value =
      "Another tab has a pending save. Finish it first, then save your text here.";
    ui.review.hidden = false;
    return undefined;
  }
  if (!latest) ui.form.reset();
  ui.status.value = latest
    ? "Another tab changed the pending article. Review this copy before retrying."
    : "This copy is no longer pending. Check your library before saving again.";
  return latest;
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
function captureView(
  selection: Selection,
): ConnectedCaptureView & Pick<Selection, "current"> {
  return {
    identity: selection.identity,
    current: selection.current,
    check() {
      if (!selection.current()) throw Error("Library selection changed.");
    },
  };
}

/** Reveal a successfully opened queue and clear any retired read-only copy.
 * @param panel - Disclosure currently owned by the selected library.
 * @param ui - Controls within the disclosure.
 * @param pending - The article available to retry in this library.
 */
function showQueue(
  panel: HTMLDetailsElement,
  ui: Controls,
  pending: ConnectedPendingCapture | undefined,
) {
  panel.hidden = false;
  panel.open = !!pending;
  ui.review.hidden = true;
  if (!pending && ui.text.readOnly) ui.form.reset();
  display(ui, pending, false);
  ui.status.value = pending
    ? "A previous save is waiting for confirmation."
    : "";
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
  showQueue(panel, ui, pending);
  const run = async (discard: boolean) => {
    if (!current() || ui.submit.disabled || (discard && !pending)) return;
    ui.review.hidden = true;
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
      const message = failure(error, pending, discard);
      pending = await reconcileFailure(db, view, { ui, pending, message });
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
