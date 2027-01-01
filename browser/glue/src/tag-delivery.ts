import { articleTransport, type ArticleSession } from "./article-transport";
import { confirmedScope } from "./confirmed";
import { csrfFor } from "./session";
import {
  confirmTag,
  readPendingTag,
  stageTag,
  tagChoice,
  tagWitness,
  type TagAction,
  type TagCommand,
  type TagOutcome,
} from "./tag-outbox";

const maxIdLength = 64;
const identityKeys = [
  "server",
  "account",
  "library",
  "device",
  "epoch",
] as const;

/** Bind the cookie check and subsequent transactions to the original selection.
 * @param session - Mounted replica, cookie identity and view lifetime.
 * @returns Detached transport inputs and a guard against replacement during I/O.
 */
function pinSession(session: ArticleSession): ArticleSession {
  const { binding: original, check, signal } = session;
  const { local, incarnation, last_sequence, remote } = original;
  const { server, account, library, device, epoch } = session.identity;
  const identity = { server, account, library, device, epoch };
  const binding = {
    local,
    incarnation,
    last_sequence,
    remote: {
      server: remote.server,
      account: remote.account,
      library: remote.library,
    },
    device: original.device,
    epoch: original.epoch,
  };
  const scope = confirmedScope(binding);
  const boundedId = (id: unknown) =>
    typeof id === "string" && id.length > 0 && id.length <= maxIdLength;
  if (
    !scope.every(boundedId) ||
    !identityKeys.every((key) => boundedId(identity[key]))
  )
    throw Error("Invalid tag session.");
  const checkSelection = () => {
    signal?.throwIfAborted();
    check();
    const { binding: live, identity: mounted } = session;
    const current = confirmedScope(live);
    if (
      scope.some((id, index) => id !== current[index]) ||
      identityKeys.some((key) => identity[key] !== mounted[key]) ||
      check !== session.check ||
      signal !== session.signal
    )
      throw Error("Library selection changed.");
    signal?.throwIfAborted();
  };
  checkSelection();
  const grant = csrfFor(identity);
  return {
    binding,
    identity,
    ...(signal ? { signal } : {}),
    check: () => {
      checkSelection();
      if (csrfFor(identity) !== grant) throw Error("Session changed.");
    },
  };
}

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
 * @param action - Command and displayed membership target, or exact operation to retry.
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
    retry === undefined && "item" in command
      ? tagWitness(command.item, action.displayed)
      : undefined;
  const selected = pinSession(session);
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
