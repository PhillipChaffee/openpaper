import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { freeze, requestBody } from "./connected-capture-wire";
import { mountReceiver, retireReceiver } from "./reader-receiver";
import type { Wire } from "./generated/wire";

await initializeStore({ module_or_path: browserStoreBinary() });
const uuid = "56565656-5656-4565-8565-565656565656";
const identity = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};
const fetcher = vi.fn<typeof fetch>();
const deadline = 15_000;
const sessionDelay = 5_000;
const sessionPath = "/v1/session";
const capturePath = "/v1/captures";
type Phase = "session" | "save" | "receipt";
type Begin = { payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } } };

beforeEach(() => {
  fetcher.mockReset();
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("localStorage", {
    getItem: () =>
      JSON.stringify({ device: identity.device, csrf: "synthetic-csrf" }),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * Generate the independent service acknowledgement over the exact received Begin.
 * @param body - Immutable linked capture request.
 * @returns Exact text of the verified server receipt.
 */
async function acknowledgement(body: string) {
  const { frame } = JSON.parse(body) as { frame: string };
  const manifest = (JSON.parse(frame) as Begin).payload.Capture.Begin;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(frame),
  );
  const payload_hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return JSON.stringify({
    version: "v1",
    payload: {
      Receipt: {
        version: "v1",
        capture: manifest.capture,
        destination: manifest.destination,
        payload_hash,
        item: "item:" + uuid,
      },
    },
  });
}

/**
 * Produce manually releasable synthetic service promises.
 * @returns Promise and explicit completion capability.
 */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

/**
 * Stall one service phase and allow the same receiver to retry normally afterward.
 * @param phase - The network stage deliberately held open.
 * @returns Signals observed during delivery and explicit stall controls.
 */
function timeoutService(phase: Phase) {
  const stalled = deferred<AbortSignal>();
  const late = deferred<Response>();
  const canceled = vi
    .fn<() => Promise<void>>()
    .mockRejectedValue(Error("Source cleanup failed"));
  let retry = false;
  fetcher.mockImplementation(async (path, options) => {
    const signal = options?.signal;
    if (!signal) throw Error("Missing receiver-wide deadline");
    if (path === sessionPath) {
      if (phase === "session" && !retry) {
        stalled.resolve(signal);
        return late.promise;
      }
      if (phase === "save" && !retry)
        await new Promise<void>((resolve) => {
          setTimeout(resolve, sessionDelay);
        });
      return Response.json(identity);
    }
    if (path !== capturePath || typeof options.body !== "string")
      throw Error("Unexpected request");
    if (!retry && phase === "save") {
      stalled.resolve(signal);
      return late.promise;
    }
    if (!retry && phase === "receipt") {
      stalled.resolve(signal);
      return new Response(new ReadableStream<Uint8Array>({ cancel: canceled }));
    }
    return new Response(await acknowledgement(options.body));
  });
  return {
    stalled,
    late,
    canceled,
    retry: () => {
      retry = true;
    },
  };
}

/**
 * Mount the production receiver on a synthetic top-level reader with genuine DOM events.
 * @returns Current controls and a document-scoped delivery callback.
 */
function mountedReader() {
  const host = { isSecureContext: true };
  vi.stubGlobal("location", { origin: "https://reader.example.test" });
  vi.stubGlobal("window", Object.assign(host, { top: host }));
  const button = { textContent: "", onclick: () => {}, setAttribute: vi.fn() };
  const status = { textContent: "" };
  const dataset: Record<string, string> = {};
  const panel = Object.assign(new EventTarget(), {
    dataset,
    hidden: true,
    isConnected: true,
    querySelector: (tag: string) => (tag === "button" ? button : status),
  });
  const download = { disabled: false, click: vi.fn() };
  const recheck = vi.fn(async () => {});
  const root = panel as unknown as HTMLElement;
  mountReceiver(root, {
    identity,
    folders: vi.fn(),
    tags: vi.fn(),
    current: () => true,
    recheck,
    download: download as unknown as HTMLButtonElement,
  });
  button.onclick();
  const { nonce } = JSON.parse(panel.dataset["openpaperReceiver"] ?? "") as {
    nonce: string;
  };
  return {
    panel,
    status,
    download,
    recheck,
    close: () => {
      retireReceiver(root);
    },
    deliver: (body: string) => {
      const ticket = crypto.randomUUID();
      const response = new Promise<string>((resolve) => {
        panel.addEventListener(
          "openpaper-receipt-" + ticket,
          (event) => {
            resolve((event as CustomEvent<string>).detail);
          },
          { once: true },
        );
      });
      panel.dispatchEvent(
        new CustomEvent("openpaper-capture-v1", {
          detail: JSON.stringify({ nonce, ticket, body }),
        }),
      );
      return response;
    },
  };
}

it.each(["session", "save", "receipt"] as const)(
  "releases the same reader's busy state after a hung %s and retries identical bytes",
  async (phase) => {
    const body = requestBody(
      identity,
      freeze(
        identity,
        {
          text: "A linked article.",
          title: "Timeout retry",
          url: "https://source.example/path",
        },
        "BrowserSnapshot",
      ),
    );
    const ui = mountedReader();
    const transport = timeoutService(phase);
    const invitation = ui.panel.dataset["openpaperReceiver"];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sending = ui.deliver(body);
      if (phase === "save") await vi.advanceTimersByTimeAsync(sessionDelay);
      const signal = await transport.stalled.promise;
      expect(signal.aborted).toBe(false);
      const remaining = phase === "save" ? deadline - sessionDelay : deadline;
      await vi.advanceTimersByTimeAsync(remaining - 1);
      expect(ui.status.textContent).toContain("Saving an article");
      await vi.advanceTimersByTimeAsync(1);
      expect(await sending).toBe("");
      expect(signal.aborted).toBe(true);
      expect(ui.status.textContent).toContain("Retry in the extension");
      expect(ui.download.click).not.toHaveBeenCalled();
      expect(ui.recheck).not.toHaveBeenCalled();
      expect(transport.canceled).toHaveBeenCalledTimes(
        phase === "receipt" ? 1 : 0,
      );
      transport.retry();
      expect(await ui.deliver(body)).toBe(await acknowledgement(body));
      expect(ui.status.textContent).toContain("Article saved");
      expect(ui.download.click).toHaveBeenCalledOnce();
      expect(ui.panel.dataset["openpaperReceiver"]).toBe(invitation);
      const posts = fetcher.mock.calls.filter(([path]) => path === capturePath);
      expect(posts.map(([, options]) => options?.body)).toEqual(
        phase === "session" ? [body] : [body, body],
      );
      expect(posts.at(-1)?.[1]?.signal?.aborted).toBe(false);
      expect(posts.at(-1)?.[1]?.signal).not.toBe(signal);
      expect(vi.getTimerCount()).toBe(0);
      transport.late.resolve(
        phase === "session"
          ? Response.json(identity)
          : new Response(await acknowledgement(body)),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(
        fetcher.mock.calls.filter(([path]) => path === capturePath),
      ).toEqual(posts);
      expect(ui.download.click).toHaveBeenCalledOnce();
    } finally {
      ui.close();
    }
  },
);
