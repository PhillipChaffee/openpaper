import { afterEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  assignment,
  binding,
  capability,
  identity,
} from "./favorites-transport-fixture";
import { favoritesTransport } from "./favorites-transport";
import { SessionRejected } from "./session";
import { initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Serve one failure while letting the independent session checks succeed.
 * @param response - Original bounded response, including a pending or invalid body.
 * @param capabilitiesFail - Reject negotiation itself when requested.
 * @returns Whether the failing request has already been sent.
 */
function rejectRequest(response: Response, capabilitiesFail = false) {
  let sent = false;
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: identity.device, csrf: "grant" }),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((path) => {
      if (path === "/v1/session")
        return Promise.resolve(Response.json(identity));
      if (path === "/v1/capabilities" && !capabilitiesFail)
        return Promise.resolve(Response.json(capability));
      sent = true;
      return Promise.resolve(response);
    }),
  );
  return () => sent;
}

it.each([
  [401, SessionRejected],
  [409, "Enrollment changed"],
] as const)(
  "preserves the correct HTTP %i error when enrollment changes after sending",
  async (status, expected) => {
    const sent = rejectRequest(Response.json({}, { status }));
    const transport = await favoritesTransport({
      binding,
      identity,
      check: () => {},
      checkEnrollment: () =>
        sent()
          ? Promise.reject(Error("Enrollment changed"))
          : Promise.resolve(),
    });
    await expect(transport?.set(assignment)).rejects.toThrow(expected);
  },
);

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
  rejectRequest(response, route === "capabilities");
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
