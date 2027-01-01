import { afterEach, expect, it, vi } from "vitest";
import {
  AnnotationStatusError,
  articleAnnotationTransport,
} from "./article-annotation-transport";
import {
  article,
  assignment,
  blockedBody,
  mockAnnotationService,
  page,
  pause,
  receipt,
} from "./article-annotation-transport-fixture";
import { identity } from "./favorites-transport-fixture";
import { SessionRejected } from "./session";

const retired = "Enrollment retired";
const changed = "Session changed";
const selectionChanged = "Library selection changed";
const stopped = "Reader stopped";
const foreignAccount = "account:550e8400-e29b-41d4-a716-446655440001";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("requires explicit enrollment before network and pins the unique scoped session", async () => {
  const service = mockAnnotationService();
  const negotiate = () =>
    articleAnnotationTransport(service.selected, article, service.enroll);
  service.enroll.mockRejectedValueOnce(Error(retired));
  await expect(negotiate()).rejects.toThrow(retired);
  await expect(
    articleAnnotationTransport(
      service.selected,
      article,
      undefined as unknown as typeof service.enroll,
    ),
  ).rejects.toBeDefined();
  const gate = pause();
  service.enroll.mockReturnValueOnce(gate.pending);
  const pending = negotiate();
  service.selected.binding.remote.account = "other";
  gate.finish();
  await expect(pending).rejects.toThrow(selectionChanged);
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("checks grants and enrollment throughout negotiation", async () => {
  const service = mockAnnotationService();
  const negotiate = () =>
    articleAnnotationTransport(service.selected, article, service.enroll);
  const gate = pause();
  service.enroll.mockReturnValueOnce(gate.pending);
  const pending = negotiate();
  service.live.grant = "replacement";
  gate.finish();
  await expect(pending).rejects.toThrow(changed);
  expect(service.fetcher).not.toHaveBeenCalled();
  service.session.mockImplementationOnce(() => {
    service.enroll.mockRejectedValueOnce(Error(retired));
    return Promise.resolve(Response.json(identity));
  });
  await expect(negotiate()).rejects.toThrow(retired);
  expect(service.capability).not.toHaveBeenCalled();
  service.capability.mockImplementationOnce(() => {
    service.enroll.mockRejectedValueOnce(Error(retired));
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  await expect(negotiate()).rejects.toThrow(retired);
  expect(service.posts()).toEqual([]);
});

it("checks cursor after the cookie and declines retired enrollment before POST", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  const stale = Error("Cursor changed");
  service.enroll.mockImplementation((after) =>
    after === 1 ? Promise.reject(stale) : Promise.resolve(true),
  );
  await expect(transport?.changes(1)).rejects.toBe(stale);
  expect(service.posts()).toEqual([]);
  service.enroll.mockResolvedValue(true);
  service.session.mockImplementationOnce(() => {
    service.enroll.mockRejectedValueOnce(Error(retired));
    return Promise.resolve(Response.json(identity));
  });
  await expect(transport?.set(assignment)).rejects.toThrow(retired);
  expect(service.posts()).toEqual([]);
});

it("refuses a changed live account, selected identity or grant without replay", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  service.live.identity.account = foreignAccount;
  await expect(transport?.changes(0)).rejects.toBeInstanceOf(SessionRejected);
  service.live.identity = structuredClone(identity);
  service.selected.identity.device = "other";
  await expect(transport?.set(assignment)).rejects.toThrow(selectionChanged);
  service.selected.identity = structuredClone(identity);
  service.live.grant = "replacement";
  await expect(transport?.changes(0)).rejects.toThrow(changed);
  expect(service.posts()).toEqual([]);
  service.live.grant = "grant";
  service.post.mockImplementationOnce(() => {
    service.live.identity.account = foreignAccount;
    return Promise.resolve(Response.json(receipt));
  });
  await expect(transport?.set(assignment)).rejects.toBeInstanceOf(
    SessionRejected,
  );
  expect(service.posts()).toHaveLength(1);
});

it.each([401, 403, 409, 413, 500])(
  "disposes HTTP %s response without consuming its private body",
  async (status) => {
    const service = mockAnnotationService();
    const transport = await articleAnnotationTransport(
      service.selected,
      article,
      service.enroll,
    );
    const body = blockedBody(status);
    service.post.mockResolvedValueOnce(body.response);
    const error: unknown = await transport
      ?.set(assignment)
      .catch((failure: unknown) => failure);
    const outcome =
      error instanceof AnnotationStatusError
        ? ["annotation", error.status]
        : error instanceof SessionRejected
          ? ["session", undefined]
          : ["generic", undefined];
    const expected = new Map([
      [401, ["session", undefined]],
      [403, ["session", undefined]],
      [409, ["annotation", 409]],
      [413, ["annotation", 413]],
      [500, ["generic", undefined]],
    ]);
    expect(outcome).toEqual(expected.get(status));
    expect(error).not.toHaveProperty("bytes");
    expect(body.cancel).toHaveBeenCalledOnce();
    expect(service.posts()).toHaveLength(1);
  },
);

it("does not expose an otherwise recoverable status after enrollment or session is lost", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  service.post.mockImplementationOnce(() => {
    service.enroll.mockRejectedValueOnce(Error(retired));
    return Promise.resolve(new Response(null, { status: 409 }));
  });
  await expect(transport?.changes(0)).rejects.toThrow(retired);
  service.post.mockImplementationOnce(() => {
    service.live.identity.account = foreignAccount;
    return Promise.resolve(new Response(null, { status: 413 }));
  });
  await expect(transport?.set(assignment)).rejects.toBeInstanceOf(
    SessionRejected,
  );
  expect(service.posts()).toHaveLength(2);
});

it("cancels streaming when enrollment changes after reading begins", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(source) {
          service.enroll.mockRejectedValueOnce(Error(retired));
          source.enqueue(new TextEncoder().encode("{"));
          return new Promise<void>(() => {});
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
  );
  service.post.mockResolvedValueOnce(response);
  await expect(transport?.changes(0)).rejects.toThrow(retired);
  expect(cancel).toHaveBeenCalledOnce();
  expect(service.posts()).toHaveLength(1);
});

it("cancels an oversized streamed reply even with a plausible Content-Length", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  const cancel = vi.fn();
  const frame = new Uint8Array(131073).fill(32);
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(source) {
          source.enqueue(frame);
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
    { headers: { "Content-Length": "10" } },
  );
  service.post.mockResolvedValueOnce(response);
  await expect(transport?.changes(0)).rejects.toThrow("exceeds");
  expect(cancel).toHaveBeenCalledOnce();
  expect(service.posts()).toHaveLength(1);
});

it("cancels the stalled body on timeout and abort, without replay", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  const stalled = blockedBody();
  service.post.mockResolvedValueOnce(stalled.response);
  const timed = expect(transport?.changes(0)).rejects.toThrow("timed out");
  await stalled.started;
  await vi.advanceTimersByTimeAsync(15000);
  await timed;
  expect(stalled.cancel).toHaveBeenCalledOnce();
  const blocked = blockedBody();
  service.post.mockResolvedValueOnce(blocked.response);
  const aborted = expect(transport?.set(assignment)).rejects.toThrow(stopped);
  await blocked.started;
  service.controller.abort(Error(stopped));
  await aborted;
  await expect(transport?.set(assignment)).rejects.toThrow(stopped);
  expect(blocked.cancel).toHaveBeenCalledOnce();
  expect(service.posts()).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("discards and cancels a late success after grant changes before reading", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  const body = blockedBody();
  service.post.mockImplementationOnce(() => {
    service.live.grant = "replacement";
    return Promise.resolve(body.response);
  });
  await expect(transport?.changes(0)).rejects.toThrow(changed);
  expect(body.cancel).toHaveBeenCalledOnce();
  expect(service.posts()).toHaveLength(1);
});

it("checks enrollment at final cookie verification and rejects aborted late headers", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  service.post.mockImplementationOnce(() => {
    service.session.mockImplementationOnce(() => {
      service.enroll.mockRejectedValueOnce(Error(retired));
      return Promise.resolve(Response.json(identity));
    });
    return Promise.resolve(Response.json(page));
  });
  await expect(transport?.changes(0)).rejects.toThrow(retired);
  const reached = pause();
  const gate = pause();
  const body = blockedBody();
  service.post.mockImplementationOnce(async () => {
    reached.finish();
    await gate.pending;
    return body.response;
  });
  const pending = expect(transport?.set(assignment)).rejects.toThrow(stopped);
  await reached.pending;
  service.controller.abort(Error(stopped));
  await pending;
  gate.finish();
  await vi.waitFor(() => {
    expect(body.cancel).toHaveBeenCalledOnce();
  });
  expect(service.posts()).toHaveLength(2);
});
