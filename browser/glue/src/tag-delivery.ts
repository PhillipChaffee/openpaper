import { articleTransport, type ArticleSession } from "./article-transport";
import { pinSession } from "./delivery-session";
import {
  confirmTag,
  readPendingTag,
  stageTag,
  tagChoice,
  tagTarget,
  type TagAction,
  type TagCommand,
  type TagOutcome,
} from "./tag-outbox";

/** Compare the complete validated protocol command without rebuilding the POST.
 * @param chosen - Detached user choice.
 * @param saved - Command recovered from the verified reservation.
 * @returns Whether the retry still describes the original tag operation.
 */
function matches(chosen: TagCommand, saved: TagCommand) {
  if (chosen.tag !== saved.tag) return false;
  switch (chosen.command) {
    case "CreateTag":
      return saved.command === "CreateTag";
    case "AddTag":
      return (
        saved.command === "AddTag" &&
        chosen.item === saved.item &&
        chosen.membership === saved.membership
      );
    case "RemoveTag":
      return (
        saved.command === "RemoveTag" &&
        chosen.item === saved.item &&
        chosen.observed.length === saved.observed.length &&
        chosen.observed.every((id, index) => id === saved.observed[index])
      );
  }
}

/** Deliver one explicit tag choice from its verified, immutable reservation.
 * @param db - Reader database holding the shared device queue.
 * @param session - Selected replica and the initiating view's liveness check.
 * @param action - Command and optional creation or required membership target, or exact operation to retry.
 * @returns The verified terminal result. The resource feed owns the confirmed view.
 */
export async function deliverTag(
  db: IDBDatabase,
  session: ArticleSession,
  action: TagAction,
): Promise<TagOutcome> {
  const { retry } = action;
  const command = tagChoice(action.command, retry);
  const displayed =
    retry === undefined ? tagTarget(command, action.displayed) : undefined;
  const selected = pinSession(session, "Invalid tag session.");
  const { binding } = selected;
  const { guard, send } = await articleTransport(
    selected,
    "Tag update timed out.",
  );
  guard();
  const pending =
    retry === undefined
      ? await stageTag(db, binding, { command, displayed, guard })
      : await readPendingTag(db, binding, guard);
  guard();
  if (
    !pending ||
    (retry !== undefined && pending.operation !== retry) ||
    !matches(command, pending.command)
  )
    throw Error("The pending tag update changed.");
  const replyBytes = await send("/v2/mutations", pending.bytes);
  guard();
  return confirmTag(db, binding, {
    operation: pending.operation,
    replyBytes,
    guard,
  });
}
