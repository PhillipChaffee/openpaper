import { guardFor, type LibraryView } from "./article-transport";
import { PendingLibraryEdit } from "./archive-outbox";
import { StaleArticleSelection } from "./archive-outbox-store";
import { deliverOrder } from "./order-delivery";
import type { OrderWitness } from "./order-intent";
import type { OrderAction } from "./order-outbox";
import { SessionRejected } from "./session";

export type OrderSubmission = OrderWitness & {
  action: OrderAction;
  current: () => boolean;
};

const uncertain =
  "Could not confirm the order. Check your connection and download again.";

/** Preserve known results even if the picker or the following download fails.
 * @param db - Selected browser store.
 * @param view - Account scope that owns the queue and verified download.
 * @param request - One explicit move or retry with its narrower presentation guard.
 * @returns User-facing result and whether the download reached the end of the feed.
 */
export async function submitOrder(
  db: IDBDatabase,
  view: LibraryView,
  request: OrderSubmission,
) {
  const active = () => view.active() && request.current();
  let outcome;
  try {
    outcome = await deliverOrder(
      db,
      {
        ...view,
        projection: request.projection,
        check: guardFor({ ...view, active }),
      },
      request.action,
    );
  } catch (error) {
    if (error instanceof SessionRejected) {
      if (view.active()) await view.recheck();
      return { message: "Sign in again to check the order." };
    }
    if (error instanceof PendingLibraryEdit)
      return {
        message:
          "Another edit is in progress. Check the list and Library settings.",
      };
    if (error instanceof StaleArticleSelection)
      return {
        message: "The list changed. Download articles and select again.",
      };
    return { message: uncertain };
  } finally {
    if (view.active()) await view.refresh().catch(() => {});
  }
  const downloaded =
    view.active() && (await view.download().catch(() => false));
  if (outcome === "RejectedInvalidState" || outcome === "RejectedDeleted")
    return {
      message:
        "The server declined the order change. Check the latest library.",
      downloaded,
    };
  const message =
    outcome === "NoOp" ? "The order was already up to date." : "Order saved.";
  return { message, downloaded };
}
