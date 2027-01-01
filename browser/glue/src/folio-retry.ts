import { label } from "./reading-controls";

type Retry<T> = {
  label: string;
  key: (pending: T) => string;
  send: (pending: T) => Promise<void>;
  describe: (pending: T) => string;
  className: string;
};

/** Keep a keyboard target available while a verified operation is checked or resolves.
 * @param rows - Stable list insertion point.
 * @param action - Presentation and dispatch of this kind of pending work.
 * @returns Queue and live result painters with a navigation fence.
 */
export function retryNotice<T>(rows: HTMLElement, action: Retry<T>) {
  const notice = document.createElement("div");
  notice.className = "folio-recovery " + action.className;
  notice.hidden = true;
  const status = label("span", "");
  status.setAttribute("role", "status");
  status.tabIndex = -1;
  notice.append(status);
  rows.before(notice);
  const paint = (pending: T | undefined, feedback: string) => {
    const context = pending
      ? action.describe(pending) + " · Waiting for confirmation."
      : "";
    const offline = pending && !navigator.onLine ? "Reconnect to retry." : "";
    const message = [feedback, context, offline].filter(Boolean).join(" ");
    if (status.textContent !== message) status.textContent = message;
    notice.hidden = !message;
  };
  return { status, paint, ...retryButton(notice, status, action) };
}

/** Replace a retry only when the exact command or its owning presentation changes.
 * @param notice - Persistent recovery container.
 * @param status - Focus target after an operation resolves.
 * @param action - Label, identity and dispatcher for this kind of pending work.
 * @returns Renderer and navigation invalidation callback.
 */
function retryButton<T>(
  notice: HTMLElement,
  status: HTMLElement,
  action: Retry<T>,
) {
  let previous: string | undefined;
  let retry: HTMLButtonElement | undefined;
  const reconcile = (pending: T | undefined, busy: boolean) => {
    const key = pending && action.key(pending);
    const changed = previous !== key;
    const disabled = busy || !navigator.onLine;
    if (changed) {
      const focused =
        retry === document.activeElement || status === document.activeElement;
      retry = pending ? label("button", action.label) : undefined;
      if (pending && retry) {
        retry.type = "button";
        const button = retry;
        retry.onclick = () => {
          if (retry !== button || !button.isConnected || button.disabled)
            return;
          return action.send(pending);
        };
        notice.replaceChildren(status, retry);
      } else notice.replaceChildren(status);
      previous = key;
      if (focused) (disabled ? status : (retry ?? status)).focus();
    }
    if (retry) retry.disabled = disabled;
    return changed;
  };
  return {
    reconcile,
    renew: () => {
      previous = undefined;
    },
  };
}
