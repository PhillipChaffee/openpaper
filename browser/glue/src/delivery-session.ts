import type { ArticleSession } from "./article-transport";
import { confirmedScope } from "./confirmed";
import { csrfFor } from "./session";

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
 * @param invalid - Caller-specific error for malformed identity fields.
 * @returns Detached transport inputs and a guard against replacement during I/O.
 */
export function pinSession(
  session: ArticleSession,
  invalid: string,
): ArticleSession {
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
    throw Error(invalid);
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
