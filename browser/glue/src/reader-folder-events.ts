import {
  choiceProtocols,
  type ChoiceKind,
  folderTimeout,
  validChoiceOffset,
} from "./linked-folder-protocol";
import type { readerChoiceSource } from "./reader-folder-source";

type ChoiceReader = ReturnType<typeof readerChoiceSource>;
const maxRequest = 256;
const requestFields = 4;
const ticketPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/** Recognize only the bounded string request addressed to this invitation.
 * @param event - Event delivered on the opted-in panel.
 * @param nonce - Token issued by this mounted reader.
 * @returns The request ticket and page boundary, or undefined for unrelated input.
 */
function choiceRequest(event: Event, nonce: string) {
  const raw: unknown = (event as CustomEvent<unknown>).detail;
  if (typeof raw !== "string" || raw.length > maxRequest) return;
  try {
    const data = JSON.parse(raw) as {
      nonce?: unknown;
      ticket?: unknown;
      offset?: unknown;
      deadline?: unknown;
    } | null;
    if (
      data?.nonce === nonce &&
      Object.keys(data).length === requestFields &&
      typeof data.ticket === "string" &&
      ticketPattern.test(data.ticket) &&
      validChoiceOffset(data.offset) &&
      typeof data.deadline === "number" &&
      Number.isSafeInteger(data.deadline) &&
      data.deadline > Date.now()
    )
      return {
        ticket: data.ticket,
        offset: data.offset,
        deadline: Math.min(data.deadline, Date.now() + folderTimeout),
      };
  } catch {
    // Ignore malformed messages without exposing reader state.
  }
  return;
}

/** Serve one local page of the requested kind at a time until the registered invitation retires.
 * @param panel - Opted-in top-frame receiver.
 * @param source - Type and local reader for this event.
 * @param source.kind - Expected entity for the request and correlated reply.
 * @param source.read - Guarded local page lookup.
 * @param link - Registered nonce, lifetime and exact invitation check.
 * @param link.nonce - Current reader token.
 * @param link.signal - Aborted when stopped, remounted or reloaded.
 * @param link.current - Whether the registered reader, marker and account are still current.
 */
export function listenForChoiceRequests(
  panel: HTMLElement,
  source: { kind: ChoiceKind; read: ChoiceReader },
  link: { nonce: string; signal: AbortSignal; current: () => boolean },
) {
  const protocol = choiceProtocols[source.kind];
  const origin = location.origin;
  const marker = panel.dataset["openpaperReceiver"];
  const current = () =>
    link.current() &&
    location.origin === origin &&
    document.getElementById("extension-receiver") === panel &&
    panel.dataset["openpaperReceiver"] === marker;
  let pending = false;
  panel.addEventListener(
    protocol.requestEvent,
    (event) => {
      const request = choiceRequest(event, link.nonce);
      if (!request || !current()) return;
      const reply = (detail: string) =>
        panel.dispatchEvent(
          new CustomEvent(protocol.replyPrefix + request.ticket, { detail }),
        );
      if (pending) {
        reply("");
        return;
      }
      pending = true;
      let done = false;
      const finish = (detail: string) => {
        if (done) return;
        done = true;
        pending = false;
        clearTimeout(timer);
        link.signal.removeEventListener("abort", cancel);
        window.removeEventListener("pagehide", cancel);
        reply(detail);
      };
      const cancel = () => {
        finish("");
      };
      const timer = setTimeout(cancel, request.deadline - Date.now());
      link.signal.addEventListener("abort", cancel, { once: true });
      window.addEventListener("pagehide", cancel, { once: true });
      const check = () => {
        if (done || Date.now() >= request.deadline || !current())
          throw Error(source.kind + " lookup expired.");
      };
      void source
        .read(request.offset, check)
        .then((page) => {
          const detail = JSON.stringify(page);
          check();
          finish(detail);
        })
        .catch(cancel);
    },
    { signal: link.signal },
  );
}
