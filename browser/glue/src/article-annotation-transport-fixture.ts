import { vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  assignment as favorite,
  capability,
  identity,
  remote,
  binding,
} from "./favorites-transport-fixture";
import { initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });

export const changesRoute = "/v2/article-annotations/changes";
export const setRoute = "/v2/article-annotations/set";
export const feature = "article_annotations_v1";
export const capabilities = { ...capability, features: [feature] };
const body = "😀 e\u0301 repeat repeat 🦉 end";
const hexRadix = 16;
const hexDigits = 2;
const digest = Array.from(
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)),
  ),
  (byte) => byte.toString(hexRadix).padStart(hexDigits, "0"),
).join("");
const ref = { item: favorite.item, generation: 2, digest };
export const article = { ref, text: body };
export const scope = { destination: remote, epoch: identity.epoch, ...ref };
export const first = "annotation:550e8400-e29b-41d4-a716-446655440001";
export const second = "annotation:550e8400-e29b-41d4-a716-446655440002";
export const assignment = {
  id: first,
  expected_revision: 0,
  start: 2,
  end: 4,
  note: 'note\n"<&>\\\u0000😀',
};
export const entry = {
  id: first,
  revision: 1,
  start: assignment.start,
  end: assignment.end,
  note: assignment.note,
};
export const deletion = {
  id: first,
  expected_revision: 1,
  start: null,
  end: null,
  note: null,
};
export const tombstone = {
  id: first,
  revision: 2,
  start: null,
  end: null,
  note: null,
};
export const page = { ...scope, after: 0, entries: [entry], more: true };
export const receipt = { ...scope, entry };

/** Make a controlled promise for gaps around network and storage boundaries.
 * @returns A pending promise and its release callback.
 */
export function pause() {
  let finish = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { pending, finish };
}

/** Model a reply whose stream stalls after one chunk.
 * @param status - Synthetic HTTP outcome.
 * @returns Stream cancellation and evidence that consumption began.
 */
export function blockedBody(status = 200) {
  const started = pause();
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(source) {
          source.enqueue(new TextEncoder().encode("{"));
          started.finish();
          return new Promise<void>(() => {});
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
    { status },
  );
  return { response, started: started.pending, cancel };
}

/** Install a synthetic session and Wasm-compatible service with separate liveness fences.
 * @returns Request history, enrollment, grant and session controls.
 */
export function mockAnnotationService() {
  const live = {
    identity: structuredClone(identity),
    grant: "grant",
    device: identity.device,
  };
  const controller = new AbortController();
  const selected = {
    binding: structuredClone(binding),
    identity: structuredClone(identity),
    check: vi.fn(),
    signal: controller.signal,
  };
  const enroll = vi.fn<(after?: number) => Promise<unknown>>(() =>
    Promise.resolve(true),
  );
  const capability = vi.fn(() => Promise.resolve(Response.json(capabilities)));
  const post = vi.fn(() => Promise.resolve(Response.json(receipt)));
  const session = vi.fn(() => Promise.resolve(Response.json(live.identity)));
  const fetcher = vi.fn<typeof fetch>((path) => {
    if (path === "/v1/session") return session();
    if (path === "/v1/capabilities") return capability();
    return post();
  });
  const posts = () =>
    fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
  const bodies = () =>
    posts().map(([path, init]) => [
      path,
      JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as unknown,
    ]);
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: live.device, csrf: live.grant }),
  });
  vi.stubGlobal("fetch", fetcher);
  return {
    selected,
    live,
    controller,
    enroll,
    capability,
    post,
    session,
    fetcher,
    posts,
    bodies,
  };
}
