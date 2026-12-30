import type { SessionIdentity } from "./session";

const interval = 30_000;
const maxDelay = 480_000;
const backoff = 2;
const subscriptions = new WeakMap<HTMLInputElement, () => void>();

type Refresh = {
  identity: SessionIdentity;
  current: () => boolean;
  run: (signal: AbortSignal) => Promise<boolean>;
};

/** Keep an opt-in local to this origin and verified reader device.
 * @param identity - Session for the selected account and library.
 * @returns Stable key without a session cookie or authorization token.
 */
function preference(identity: SessionIdentity) {
  const { server, account, library, device, epoch } = identity;
  return (
    "openpaper:automatic-downloads:" +
    JSON.stringify([server, account, library, device, epoch])
  );
}

/** Read only an explicit opt-in, treating blocked storage as an unset preference.
 * @param key - Account-specific key.
 * @returns True if this selection requested automatic checks.
 */
function optedIn(key: string) {
  try {
    return localStorage.getItem(key) === "on";
  } catch {
    return false;
  }
}

/** Keep at most one automatic check active, even across a brief tab switch.
 * @param control - Visible opt-in for this reader.
 * @param refresh - Verified selection and bounded download operation.
 * @param lifetime - Cancelled when this reader selection is retired.
 * @returns Wake and pause callbacks that share one timer and request.
 */
function scheduler(
  control: HTMLInputElement,
  refresh: Refresh,
  lifetime: AbortSignal,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;
  let wait = interval;
  const allowed = () =>
    !lifetime.aborted &&
    control.checked &&
    control.isConnected &&
    !document.hidden &&
    navigator.onLine &&
    refresh.current();
  const pause = () => {
    clearTimeout(timer);
    pending?.abort();
  };
  const check = async () => {
    if (!allowed() || pending) return;
    const request = new AbortController();
    pending = request;
    let ok = false;
    try {
      ok = await refresh.run(request.signal);
    } catch {
      // The download controls own error reporting and retain the saved pages.
    } finally {
      pending = undefined;
      if (allowed()) {
        wait = ok ? interval : Math.min(maxDelay, backoff * wait);
        timer = setTimeout(wake, request.signal.aborted ? 0 : wait);
      }
    }
  };
  const wake = () => {
    clearTimeout(timer);
    if (!allowed()) pause();
    else void check();
  };
  return { wake, pause };
}

/** Stop timers, cancel outstanding automatic requests and forget old handlers.
 * @param control - Lifecycle owner of this account selection.
 */
export function stopAutomaticDownloads(control: HTMLInputElement) {
  subscriptions.get(control)?.();
  subscriptions.delete(control);
  control.disabled = true;
  control.checked = false;
}

/** Bind foreground checks to the verified selection with explicit local consent.
 * @param control - Checkbox in the active library.
 * @param refresh - Current identity, liveness check and download action.
 */
export function mountAutomaticDownloads(
  control: HTMLInputElement,
  refresh: Refresh,
) {
  stopAutomaticDownloads(control);
  const key = preference(refresh.identity);
  const events = new AbortController();
  const options = { signal: events.signal };
  const { wake, pause } = scheduler(control, refresh, events.signal);
  subscriptions.set(control, () => {
    events.abort();
    pause();
  });
  control.disabled = false;
  control.checked = optedIn(key);
  control.addEventListener(
    "change",
    () => {
      try {
        if (control.checked) localStorage.setItem(key, "on");
        else localStorage.removeItem(key);
      } catch {
        // The current tab still honors this choice without preference storage.
      }
      wake();
    },
    options,
  );
  window.addEventListener(
    "storage",
    (event) => {
      if (event.key !== key && event.key !== null) return;
      control.checked = optedIn(key);
      wake();
    },
    options,
  );
  document.addEventListener("visibilitychange", wake, options);
  window.addEventListener("online", wake, options);
  window.addEventListener("offline", pause, options);
  wake();
}
