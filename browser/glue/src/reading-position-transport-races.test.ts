import { afterEach, expect, it, vi } from "vitest";
import { identity } from "./favorites-transport-fixture";
import {
  assignment,
  entry,
  mockPositionService,
  receipt,
  ref,
} from "./reading-position-transport-fixture";
import { readingPositionTransport } from "./reading-position-transport";
import { SessionRejected } from "./session";

const selectionChanged = "selection changed";
const sessionChanged = "Session changed";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Pause a storage check or stream at a deterministic asynchronous boundary.
 * @returns The pending promise and its explicit completion callback.
 */
function pause() {
  let finish = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { pending, finish };
}

/** Hold an HTTP response body open until its reader is canceled.
 * @param status - Service HTTP outcome.
 * @returns A blocked frame, proof of reading, and cancellation probe.
 */
function blockedBody(status = 200) {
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

it("requires enrollment before all network work and pins the caller before waiting", async () => {
  const service = mockPositionService();
  service.enroll.mockRejectedValueOnce(Error("Enrollment disabled"));
  await expect(
    readingPositionTransport(service.selected, service.enroll),
  ).rejects.toThrow("Enrollment disabled");
  expect(service.fetcher).not.toHaveBeenCalled();
  const gate = pause();
  service.enroll.mockReturnValueOnce(gate.pending);
  const pending = readingPositionTransport(service.selected, service.enroll);
  service.selected.binding.remote.account = "other";
  gate.finish();
  await expect(pending).rejects.toThrow(selectionChanged);
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("pins the device grant before the enrollment and session awaits", async () => {
  const service = mockPositionService();
  const gate = pause();
  service.enroll.mockReturnValueOnce(gate.pending);
  const pending = readingPositionTransport(service.selected, service.enroll);
  service.live.grant = "replacement";
  gate.finish();
  await expect(pending).rejects.toThrow(sessionChanged);
  expect(service.fetcher).not.toHaveBeenCalled();
  service.session.mockImplementationOnce(() => {
    service.live.grant = "other grant";
    return Promise.resolve(Response.json(identity));
  });
  await expect(
    readingPositionTransport(service.selected, service.enroll),
  ).rejects.toThrow(sessionChanged);
  expect(service.fetcher).toHaveBeenCalledTimes(1);
});

it("checks enrollment before capability access, before POST, and before return", async () => {
  const service = mockPositionService();
  service.session.mockImplementationOnce(() => {
    service.enroll.mockRejectedValueOnce(Error("Enrollment revoked"));
    return Promise.resolve(Response.json(identity));
  });
  await expect(
    readingPositionTransport(service.selected, service.enroll),
  ).rejects.toThrow("Enrollment revoked");
  expect(service.capability).not.toHaveBeenCalled();
  const transport = await readingPositionTransport(
    service.selected,
    service.enroll,
  );
  const reached = pause();
  const gate = pause();
  service.session.mockImplementationOnce(() => {
    service.enroll.mockImplementationOnce(async () => {
      reached.finish();
      await gate.pending;
      throw Error("Enrollment retired");
    });
    return Promise.resolve(Response.json(identity));
  });
  const pending = transport?.set(assignment);
  const rejected = expect(pending).rejects.toThrow("Enrollment retired");
  await reached.pending;
  expect(service.posts()).toEqual([]);
  gate.finish();
  await rejected;
  expect(service.posts()).toEqual([]);
  service.post.mockImplementationOnce(() => {
    service.enroll.mockRejectedValueOnce(Error("Storage failed"));
    return Promise.resolve(Response.json(receipt));
  });
  await expect(transport?.set(assignment)).rejects.toThrow("Storage failed");
  expect(service.posts()).toHaveLength(1);
});

it("fences both position selectors before awaiting enrollment or the cookie", async () => {
  const service = mockPositionService();
  const transport = await readingPositionTransport(
    service.selected,
    service.enroll,
  );
  const selected = { ...ref };
  const chosen = { ...assignment };
  const get = transport?.get(selected);
  selected.digest = "other";
  expect(await get).toEqual(entry);
  const set = transport?.set(chosen);
  chosen.offset = 1;
  expect(await set).toEqual(entry);
  const { digest, offset } = assignment;
  expect(
    service
      .posts()
      .map(
        ([, init]) =>
          JSON.parse(
            new TextDecoder().decode(init?.body as Uint8Array),
          ) as unknown,
      ),
  ).toEqual([
    expect.objectContaining({ digest }),
    expect.objectContaining({ digest, offset }),
  ]);
});

it("rejects changed live accounts, selected identities or grants without retry", async () => {
  const service = mockPositionService();
  const transport = await readingPositionTransport(
    service.selected,
    service.enroll,
  );
  service.live.identity.account =
    "account:550e8400-e29b-41d4-a716-446655440001";
  await expect(transport?.get(ref)).rejects.toBeInstanceOf(SessionRejected);
  service.live.identity = structuredClone(identity);
  service.selected.identity.device = "other";
  await expect(transport?.set(assignment)).rejects.toThrow(selectionChanged);
  service.selected.identity = structuredClone(identity);
  service.live.device = "other";
  await expect(transport?.get(ref)).rejects.toThrow(sessionChanged);
  expect(service.posts()).toEqual([]);
  service.live.device = identity.device;
  service.post.mockImplementationOnce(() => {
    service.live.identity.account =
      "account:550e8400-e29b-41d4-a716-446655440001";
    return Promise.resolve(Response.json(receipt));
  });
  await expect(transport?.set(assignment)).rejects.toBeInstanceOf(
    SessionRejected,
  );
  expect(service.posts()).toHaveLength(1);
});

it("rejects stale enrollment or selection at final cookie verification", async () => {
  const service = mockPositionService();
  const transport = await readingPositionTransport(
    service.selected,
    service.enroll,
  );
  service.post.mockImplementationOnce(() => {
    service.session.mockImplementationOnce(() => {
      service.enroll.mockRejectedValueOnce(Error("Enrollment changed"));
      return Promise.resolve(Response.json(identity));
    });
    return Promise.resolve(Response.json(receipt));
  });
  await expect(transport?.get(ref)).rejects.toThrow("Enrollment changed");
  service.post.mockImplementationOnce(() => {
    service.session.mockImplementationOnce(() => {
      service.selected.binding.device = "other";
      return Promise.resolve(Response.json(identity));
    });
    return Promise.resolve(Response.json(receipt));
  });
  await expect(transport?.set(assignment)).rejects.toThrow(selectionChanged);
  expect(service.posts()).toHaveLength(2);
});

it.each([
  ["capabilities", 404, "unsupported"],
  ["capabilities", 503, "rejected"],
  ["get", 401, "session"],
  ["get", 403, "session"],
  ["get", 500, "rejected"],
  ["set", 401, "session"],
  ["set", 403, "session"],
  ["set", 409, "rejected"],
] as const)(
  "disposes a rejected %s response body immediately on HTTP %s",
  async (route, status, expected) => {
    const service = mockPositionService();
    const body = blockedBody(status);
    const negotiate = () =>
      readingPositionTransport(service.selected, service.enroll);
    const operate = async () => {
      if (route === "capabilities") {
        service.capability.mockResolvedValueOnce(body.response);
        return negotiate();
      }
      const transport = await negotiate();
      service.post.mockResolvedValueOnce(body.response);
      return route === "get" ? transport?.get(ref) : transport?.set(assignment);
    };
    expect(
      await operate().then(
        (value) => (value === undefined ? "unsupported" : "unexpected"),
        (error: unknown) =>
          error instanceof SessionRejected ? "session" : "rejected",
      ),
    ).toBe(expected);
    expect(body.cancel).toHaveBeenCalledOnce();
    expect(service.posts()).toHaveLength(route === "capabilities" ? 0 : 1);
  },
);

it("disposes successful but stale response bodies before reading", async () => {
  const service = mockPositionService();
  const transport = await readingPositionTransport(
    service.selected,
    service.enroll,
  );
  const body = blockedBody();
  service.post.mockImplementationOnce(() => {
    service.live.grant = "changed";
    return Promise.resolve(body.response);
  });
  await expect(transport?.get(ref)).rejects.toThrow(sessionChanged);
  expect(body.cancel).toHaveBeenCalledOnce();
  expect(service.posts()).toHaveLength(1);
});

it.each(["capabilities", "get", "set"] as const)(
  "times out and cancels a stalled %s response body",
  async (route) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = mockPositionService();
    const body = blockedBody();
    const negotiate = () =>
      readingPositionTransport(service.selected, service.enroll);
    const transport = route === "capabilities" ? undefined : await negotiate();
    if (route === "capabilities")
      service.capability.mockResolvedValueOnce(body.response);
    else service.post.mockResolvedValueOnce(body.response);
    const pending = expect(
      route === "capabilities"
        ? negotiate()
        : route === "get"
          ? transport?.get(ref)
          : transport?.set(assignment),
    ).rejects.toThrow("timed out");
    await body.started;
    await vi.advanceTimersByTimeAsync(15_000);
    await pending;
    expect(body.cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("aborts before negotiation and stops a reading-position body in flight", async () => {
  const service = mockPositionService();
  const controller = new AbortController();
  const retired = new AbortController();
  retired.abort(Error("Retired"));
  await expect(
    readingPositionTransport(
      { ...service.selected, signal: retired.signal },
      service.enroll,
    ),
  ).rejects.toThrow("Retired");
  expect(service.fetcher).not.toHaveBeenCalled();
  const transport = await readingPositionTransport(
    { ...service.selected, signal: controller.signal },
    service.enroll,
  );
  const body = blockedBody();
  service.post.mockResolvedValueOnce(body.response);
  const rejected = expect(transport?.get(ref)).rejects.toThrow("Canceled");
  await body.started;
  controller.abort(Error("Canceled"));
  await rejected;
  expect(body.cancel).toHaveBeenCalledOnce();
  expect(service.posts()).toHaveLength(1);
});
