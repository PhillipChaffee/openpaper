import { vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  assignment as favoriteAssignment,
  binding,
  capability,
  identity,
  remote,
} from "./favorites-transport-fixture";
import { initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });

export const getRoute = "/v2/reading-position/get";
export const setRoute = "/v2/reading-position/set";
export const feature = "reading_positions_v1";
export const capabilities = {
  ...capability,
  features: ["favorites_v1", feature],
};
const digestOctets = 32;
export const ref = {
  item: favoriteAssignment.item,
  generation: favoriteAssignment.generation,
  digest: "67".repeat(digestOctets),
  length: 3,
};
export const assignment = { ...ref, expected_revision: 0, offset: 0 };
export const entry = {
  item: ref.item,
  generation: ref.generation,
  digest: ref.digest,
  revision: 1,
  offset: 0,
};
export const receipt = { destination: remote, epoch: identity.epoch, entry };

/** Install a synthetic service with independent identity, enrollment and grant.
 * @returns Mutable session and storage fences with the actual HTTP request log.
 */
export function mockPositionService() {
  const live = {
    identity: structuredClone(identity),
    grant: "grant",
    device: identity.device,
  };
  const selected = {
    binding: structuredClone(binding),
    identity: structuredClone(identity),
    check: vi.fn(),
    signal: new AbortController().signal,
  };
  const enroll = vi.fn<() => Promise<unknown>>(() => Promise.resolve(true));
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
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: live.device, csrf: live.grant }),
  });
  vi.stubGlobal("fetch", fetcher);
  return { selected, live, enroll, capability, post, session, fetcher, posts };
}
