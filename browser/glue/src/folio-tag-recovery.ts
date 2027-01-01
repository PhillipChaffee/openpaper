import { retryNotice } from "./folio-retry";
import type { ArchiveState } from "./folio-edit-head";
import type { articleArchive } from "./article-archive";
import type { PendingTag } from "./tag-outbox";

type Source = {
  current: () => boolean;
  tag: (id: string) => string | undefined;
  title: (item: string) => string;
  send: ReturnType<typeof articleArchive>["performTag"];
};

export const retryTag = "Retry tag change";

/** Describe the queued command without inferring membership from a later feed.
 * @param source - Lookups in this library only.
 * @param pending - Verified original operation, which may predate its tag or article.
 * @returns Plain text for the recovery notice.
 */
function describe(source: Source, pending: PendingTag) {
  const { command } = pending;
  if (command.command === "CreateTag") return "Create a tag";
  const title = source.title(command.item);
  const tag = source.tag(command.tag) ?? "the selected tag";
  return command.command === "AddTag"
    ? `Add ${tag} to “${title}”`
    : `Remove ${tag} from “${title}”`;
}

/** Keep the operation reachable independently of all shelf and search filters.
 * @param rows - Persistent insertion point in the selected library.
 * @param source - Verified label projection and shared queue dispatcher.
 * @returns Queue painter and navigation fence for this list.
 */
export function tagRecovery(rows: HTMLElement, source: Source) {
  let revision = 0;
  let feedback = "";
  const send = async (pending: PendingTag) => {
    const version = revision;
    const current = () =>
      version === revision && source.current() && navigator.onLine;
    if (!current()) return;
    notice.status.focus();
    feedback = "Checking the tag change…";
    const result = await source
      .send({ current, choice: { kind: "retry", pending } })
      .catch(() => undefined);
    if (!current()) return;
    feedback =
      result?.message ??
      "Could not confirm this tag change. Check your connection.";
    paint();
  };
  const notice = retryNotice(rows, {
    className: "folio-tag-recovery",
    describe: (pending: PendingTag) => describe(source, pending),
    label: retryTag,
    send,
    key: (pending: PendingTag) =>
      JSON.stringify([pending.operation, pending.command]),
  });
  let queue: ArchiveState | undefined;
  const paint = (state = queue) => {
    queue = state;
    const pending = queue?.tag;
    if (notice.reconcile(pending, !!state?.busy)) {
      if (pending) {
        revision++;
        feedback = "";
      } else
        feedback = state?.unavailable
          ? "Could not verify the pending change."
          : "The pending tag change cleared.";
    }
    notice.paint(pending, feedback);
  };
  const leave = () => {
    revision++;
    feedback = "";
    notice.renew();
    paint();
  };
  return { paint, leave };
}
