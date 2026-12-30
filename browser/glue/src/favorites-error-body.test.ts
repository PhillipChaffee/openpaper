import { afterEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  assignment,
  binding,
  capability,
  identity,
} from "./favorites-transport-fixture";
import { favoritesTransport } from "./favorites-transport";
import { initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  ["capabilities", 404],
  ["capabilities", 503],
  ["changes", 401],
  ["set", 409],
] as const)("cancels a pending %s body on HTTP %s", async (route, status) => {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull: () => new Promise<void>(() => {}),
        cancel,
      },
      { highWaterMark: 0 },
    ),
    { status },
  );
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: identity.device, csrf: "grant" }),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((path) => {
      if (path === "/v1/session")
        return Promise.resolve(Response.json(identity));
      if (path === "/v1/capabilities" && route !== "capabilities")
        return Promise.resolve(Response.json(capability));
      return Promise.resolve(response);
    }),
  );
  const negotiation = favoritesTransport({
    binding,
    identity,
    check: () => {},
  });
  const operation =
    route === "capabilities"
      ? negotiation
      : negotiation.then<unknown>((transport) => {
          if (!transport) throw Error("Missing supported transport");
          return route === "changes"
            ? transport.changes(0)
            : transport.set(assignment);
        });
  expect(
    await operation.then(
      (value) => (value === undefined ? "unsupported" : "unexpected"),
      () => "rejected",
    ),
  ).toBe(status === 404 ? "unsupported" : "rejected");
  expect(cancel).toHaveBeenCalledOnce();
});
