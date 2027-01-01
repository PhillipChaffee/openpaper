import { deliverArchive, type ArchiveAction } from "./archive-delivery";
import { StaleArticleSelection } from "./archive-outbox-store";
import { PendingLibraryEdit, readPendingArchive } from "./archive-outbox";
import { SessionRejected } from "./session";
import { guardFor, type LibraryView } from "./article-transport";
import { folioEditHead, checked, type ArchiveState } from "./folio-edit-head";
import { submitArticleTag, type TagSubmission } from "./article-tag-action";
import { submitOrder, type OrderSubmission } from "./folio-order-action";
export const unavailable =
  "Could not verify saved article updates. Reopen the library to try again.";
const unconfirmed =
  "Could not confirm the change. Check your connection and download again.";
const inProgress = "Saving the article change…";

/** Update the retained reader only from verified resource data.
 * @param db - Browser store.
 * @param view - Selected account and the original view's callbacks.
 * @param request - Displayed action and its ownership check.
 * @param request.action - Exact intent from the clicked control.
 * @param request.current - Additional guard for a displayed selection.
 * @returns A status message independent of any untrusted service text.
 */
async function submit(
  db: IDBDatabase,
  view: LibraryView,
  request: { action: ArchiveAction; current: () => boolean },
) {
  const { identity, binding, active } = view;
  const { action, current } = request;
  let outcome;
  try {
    outcome = await deliverArchive(
      db,
      {
        identity,
        binding,
        check: guardFor({ ...view, active: () => active() && current() }),
      },
      action,
    );
  } catch (error) {
    if (error instanceof SessionRejected && active()) await view.recheck();
    if (error instanceof StaleArticleSelection) return error.message;
    if (error instanceof PendingLibraryEdit)
      return "Another library edit is pending. Check the list and Library settings.";
    return unconfirmed;
  } finally {
    if (active()) await view.refresh();
  }
  if (!active()) return "";
  const updated = await view.download();
  if (outcome === "RejectedDeleted" || outcome === "RejectedInvalidState")
    return "The server declined this change. Check the latest copy of the article.";
  return updated
    ? ""
    : "Change saved. Download again to see the latest library.";
}

type Coordinator = {
  paint: (state: ArchiveState) => void;
  owner: () => unknown;
  latest: () => ArchiveState | undefined;
  folio: boolean;
  queueChanged?: (() => Promise<void>) | undefined;
};
/** Identify a passive queue transition that also invalidates the authoring snapshot.
 * @param state - Last verified owner or unavailable queue.
 * @returns Operation key for local comparison only.
 */
function ownerKey(state: ArchiveState) {
  if (state.unavailable) return "unavailable";
  if (state.folder) return "folder";
  return (state.order ?? state.tag ?? state.pending)?.operation;
}

/** Ignore reads superseded by a newer read or the beginning of a write.
 * @param db - Authoritative local store.
 * @param view - Active account owner.
 * @param ui - Current queue and presentation.
 * @returns Queue reader and explicit invalidation hook.
 */
function queueReader(
  db: IDBDatabase,
  view: LibraryView,
  ui: Coordinator & { busy: () => boolean },
) {
  let version = 0;
  const { paint } = ui;
  const refresh = async (
    message = "",
    origin: "reader" | "settings" = "reader",
  ) => {
    const revision = ++version;
    if (ui.busy() || !view.active()) return;
    try {
      const read = ui.folio ? folioEditHead : readPendingArchive;
      const head = await read(db, view.binding, guardFor(view));
      if (revision !== version || !view.active()) return;
      const previous = ui.latest();
      const next = checked(head, message);
      paint(next);
      if (
        ui.folio &&
        origin === "reader" &&
        previous &&
        !previous.busy &&
        ownerKey(previous) !== ownerKey(next)
      )
        await ui.queueChanged?.().catch(() => {});
    } catch {
      if (revision !== version || !view.active()) return;
      paint({ message: unavailable, busy: false, unavailable: true });
    }
  };

  return {
    refresh,
    invalidate: () => {
      version++;
    },
  };
}

/** Serialize all explicit reader and list actions through one busy state.
 * @param db - Local store owning the ordered queue.
 * @param view - Live selection and delivery callbacks.
 * @param ui - Current presentation with its article lifetime.
 * @returns Passive queue check and explicit dispatchers.
 */
export function actions(db: IDBDatabase, view: LibraryView, ui: Coordinator) {
  const { paint } = ui;
  let busy = false;
  const { refresh, invalidate } = queueReader(db, view, {
    ...ui,
    busy: () => busy,
  });
  const permitted = (current: () => boolean) =>
    !busy && view.active() && current();
  const edit = async <T>(
    current: () => boolean,
    message: string,
    run: () => Promise<T>,
  ) => {
    const last = ui.latest();
    if (last?.unavailable || !permitted(current)) return;
    busy = true;
    invalidate();
    paint({ ...last, busy, unavailable: false, message });
    try {
      return await run();
    } finally {
      busy = false;
      await refresh();
    }
  };
  const performTag = (
    request: TagSubmission,
    reload?: () => Promise<boolean>,
  ) =>
    edit(request.current, "Saving the tag change…", async () => {
      if (ui.latest()?.order) return;
      const result = await submitArticleTag(db, view, request);
      if (result.confirmed && reload && !(await reload().catch(() => false)))
        result.message += " Download again to see the saved name.";
      return result;
    });
  const performOrder = (request: OrderSubmission) =>
    edit(request.current, "Saving the order change…", () =>
      submitOrder(db, view, request),
    );
  const perform = async (action: ArchiveAction, current: () => boolean) => {
    const last = ui.latest();
    if (last?.tag || last?.folder || last?.order || !permitted(current)) return;
    busy = true;
    invalidate();
    const owner = ui.owner();
    paint({ message: inProgress, busy, unavailable: false });
    const message = await submit(db, view, { action, current }).catch(
      () => unconfirmed,
    );
    busy = false;
    await refresh(ui.owner() === owner ? message : "");
    return message;
  };
  return { refresh, performTag, performOrder, perform };
}
