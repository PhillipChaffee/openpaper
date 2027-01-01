type FrameRequest = {
  origin: string;
  marker: string;
  nonce: string;
  offset: number;
  requestEvent: string;
  replyPrefix: string;
  limit: number;
  deadline: number;
};

/** Run entirely in the isolated top frame, with string-only events on the exact opt-in.
 * @param request - Public invitation, page boundary and bounded exchange parameters.
 * @returns Bounded raw reply, or an empty rejection when the reader changes or times out.
 */
export function choicePageInFrame(request: FrameRequest) {
  const panelId = "extension-receiver";
  const panel = document.getElementById(panelId);
  const current = () =>
    window.top === window &&
    location.origin === request.origin &&
    panel?.dataset["openpaperReceiver"] === request.marker &&
    document.getElementById(panelId) === panel &&
    Date.now() < request.deadline;
  if (!panel || !current()) return "";
  const ticket = crypto.randomUUID();
  const response = request.replyPrefix + ticket;
  return new Promise<string>((resolve) => {
    const finish = (value: string) => {
      clearTimeout(timer);
      panel.removeEventListener(response, receive);
      window.removeEventListener("pagehide", cancel);
      resolve(value);
    };
    const cancel = () => {
      finish("");
    };
    const receive = (event: Event) => {
      const detail: unknown = (event as CustomEvent<unknown>).detail;
      finish(
        current() &&
          typeof detail === "string" &&
          detail.length <= request.limit
          ? detail
          : "",
      );
    };
    const timer = setTimeout(cancel, request.deadline - Date.now());
    panel.addEventListener(response, receive);
    window.addEventListener("pagehide", cancel, { once: true });
    try {
      panel.dispatchEvent(
        new CustomEvent(request.requestEvent, {
          detail: JSON.stringify({
            nonce: request.nonce,
            ticket,
            offset: request.offset,
            deadline: request.deadline,
          }),
        }),
      );
    } catch {
      cancel();
    }
  });
}
