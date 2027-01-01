import type { ArchiveState } from "./folio-edit-head";
import type { articleArchive } from "./article-archive";
import type { PendingTag } from "./tag-outbox";
import { label } from "./reading-controls";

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
  const notice = document.createElement("div");
  notice.className = "folio-recovery folio-tag-recovery";
  notice.hidden = true;
  const status = label("span", "");
  status.setAttribute("role", "status");
  status.tabIndex = -1;
  notice.append(status);
  rows.before(notice);
  let revision = 0;
  let feedback = "";
  const send = async (pending: PendingTag) => {
    const version = revision;
    const current = () =>
      version === revision && source.current() && navigator.onLine;
    if (!current()) return;
    status.focus();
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
  const { reconcile, renew } = retryButton(notice, status, send);
  let queue: ArchiveState | undefined;
  const paint = (state = queue) => {
    queue = state;
    const pending = queue?.tag;
    if (reconcile(pending, !!state?.busy)) {
      if (pending) {
        revision++;
        feedback = "";
      } else if (!feedback)
        feedback = state?.unavailable
          ? "Could not verify the pending change."
          : "The pending tag change cleared.";
    }
    const context = pending
      ? describe(source, pending) + " · Waiting for confirmation."
      : "";
    const offline = pending && !navigator.onLine ? "Reconnect to retry." : "";
    const message = [feedback, context, offline].filter(Boolean).join(" ");
    if (status.textContent !== message) status.textContent = message;
    notice.hidden = !message;
  };
  const leave = () => {
    revision++;
    feedback = "";
    renew();
    paint();
  };
  return { paint, leave };
}

/** Replace a retry only when the exact command or its owning presentation changes.
 * @param notice - Persistent recovery container.
 * @param status - Focus target after an operation resolves.
 * @param send - Explicit retry for the displayed operation.
 * @returns Renderer and navigation invalidation callback.
 */
function retryButton(
  notice: HTMLElement,
  status: HTMLElement,
  send: (pending: PendingTag) => Promise<void>,
) {
  let previous: string | undefined;
  let retry: HTMLButtonElement | undefined;
  const reconcile = (pending: PendingTag | undefined, busy: boolean) => {
    const key = pending && JSON.stringify([pending.operation, pending.command]);
    const changed = previous !== key;
    if (changed) {
      const focused =
        retry === document.activeElement || status === document.activeElement;
      retry = pending ? label("button", retryTag) : undefined;
      if (pending && retry) {
        retry.type = "button";
        const button = retry;
        retry.onclick = () => {
          if (retry !== button || !button.isConnected || button.disabled)
            return;
          return send(pending);
        };
        notice.replaceChildren(status, retry);
      } else notice.replaceChildren(status);
      previous = key;
      if (focused) (retry ?? status).focus();
    }
    if (retry) retry.disabled = busy || !navigator.onLine;
    return changed;
  };
  return {
    reconcile,
    renew: () => {
      previous = undefined;
    },
  };
}
