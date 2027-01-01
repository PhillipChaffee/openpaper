import type { articleArchive } from "./article-archive";
import { retryOrder, type ArchiveState } from "./folio-edit-head";
import { folioPosition, type PositionState } from "./folio-position";
import { retryNotice } from "./folio-retry";
import type { Draft } from "./folio-selection-draft";
import type { OrderAction, PendingOrder } from "./order-outbox";
import { displayTitle } from "./resources";

type Source = {
  rows: HTMLElement;
  current: () => boolean;
  cancel: HTMLButtonElement;
  ready: () => boolean;
  snapshot: () => string;
  perform: ReturnType<typeof articleArchive>["performOrder"];
};

/** Restrict the picker to a single selected story in a confirmed manual projection.
 * @param draft - Current story selection, including its complete order.
 * @param ready - Whether the latest verification has finished.
 * @returns Position inputs in the exact order shown, or no picker.
 */
function position(
  draft: Draft | undefined,
  ready: boolean,
): PositionState | undefined {
  if (!draft?.expected || draft.selected.size !== 1 || !navigator.onLine)
    return;
  const selected = draft.shown.find((story) => draft.selected.has(story));
  if (!selected || selected.entry.summary.lifecycle === "Trashed") return;
  return {
    ready,
    expected: draft.expected,
    source: selected.entry.summary.id,
    shown: draft.shown.map(({ entry: { summary } }) => ({
      id: summary.id,
      title: displayTitle(summary.title),
    })),
  };
}

/** Share one result region between new moves and retries outside the selection toolbar.
 * @param rows - Persistent insertion point independent of search and shelf results.
 * @param retry - Explicit send of the original confirmed operation and both orders.
 * @returns Queue, result and retirement painters for one library.
 */
function recovery(
  rows: HTMLElement,
  retry: (pending: PendingOrder) => Promise<void>,
) {
  const notice = retryNotice(rows, {
    className: "folio-order-recovery",
    describe: () => "Manual order change",
    label: retryOrder,
    send: retry,
    key: ({ operation, items, expected }) =>
      JSON.stringify([operation, items, expected]),
  });
  let state: ArchiveState | undefined;
  let feedback = "";
  const paint = (queue = state) => {
    state = queue;
    const pending = state?.order;
    if (notice.reconcile(pending, !!state?.busy)) {
      feedback =
        pending || state?.unavailable
          ? ""
          : "The pending order change cleared.";
    }
    notice.paint(pending, feedback);
  };
  const report = (message: string) => {
    feedback = message;
    paint();
  };
  const leave = () => {
    notice.renew();
    report("");
  };
  return {
    status: notice.status,
    paint,
    report,
    leave,
    reconnect: () => {
      notice.renew();
      paint();
    },
    accepts: (action: OrderAction, terminal: boolean) => {
      const pending = state?.order;
      if (pending) return pending.operation === action.retryOperation;
      return terminal || !action.retryOperation;
    },
  };
}

/** Describe a verified outcome without implying that a failed refresh lost the edit.
 * @param result - Delivery and download result from the current action.
 * @param ready - Whether the retained list could be verified.
 * @returns Safe instructions for this outcome.
 */
function outcomeMessage(
  result: Awaited<ReturnType<Source["perform"]>>,
  ready: boolean,
) {
  let message =
    result?.message ??
    "Could not confirm the order. Check the list and download again.";
  if (result?.downloaded !== undefined && (!result.downloaded || !ready))
    message += " Download again to see the latest library.";
  return message;
}

/** Bind each explicit gesture to the current view. The busy transition retires
 * its controls while the original snapshot still guards delivery.
 * @param source - Live list, selection witness and shared queue coordinator.
 * @returns Picker, pending notice and view lifetime callbacks.
 */
export function folioManualOrder(source: Source) {
  let revision = 0;
  let permission = 0;
  let draft: Draft | undefined;
  const dispatch = async (
    action: OrderAction,
    valid: () => boolean,
    projection?: string,
  ) => {
    const version = revision;
    const grant = permission;
    const hash = location.hash;
    const mounted = () =>
      version === revision && hash === location.hash && source.current();
    const current = () =>
      mounted() && grant === permission && navigator.onLine && valid();
    if (!current()) return;
    notice.report("Saving the order change…");
    notice.status.focus();
    const result = await source
      .perform({ action, current, projection })
      .catch(() => undefined);
    if (!mounted() || !notice.accepts(action, result?.downloaded !== undefined))
      return;
    notice.report(outcomeMessage(result, source.ready()));
  };
  const notice = recovery(source.rows, ({ operation, items, expected }) =>
    dispatch({ items, expected, retryOperation: operation }, () => true),
  );
  const picker = folioPosition(async (action) => {
    const selected = draft;
    if (!selected?.projection) return;
    const valid = () =>
      source.ready() &&
      selected.snapshot === source.snapshot() &&
      selected.shown.every(({ button }) => button.isConnected);
    await dispatch(action, valid, selected.projection);
  });
  return {
    connection: () => {
      permission++;
      if (!navigator.onLine && picker.element.contains(document.activeElement))
        source.cancel.focus({ preventScroll: true });
      picker.paint(position(draft, source.ready()));
      notice.reconnect();
    },
    element: picker.element,
    paint: notice.paint,
    update: (selection?: Draft) => {
      draft = selection;
      picker.paint(position(draft, source.ready()));
    },
    leave: () => {
      revision++;
      notice.leave();
    },
  };
}
