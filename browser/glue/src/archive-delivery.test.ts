import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { deliverArchive } from "./archive-delivery";
import {
  confirmArchive,
  readPendingArchive,
  stageArchive,
} from "./archive-outbox";
import { currentSession, csrfFor, SessionRejected } from "./session";

vi.mock("./session", () => ({
  SessionRejected: class extends Error {},
  currentSession: vi.fn(),
  csrfFor: vi.fn(),
}));
vi.mock("./archive-outbox", () => ({
  stageArchive: vi.fn(),
  readPendingArchive: vi.fn(),
  confirmArchive: vi.fn(),
}));

await initializeStore({ module_or_path: browserStoreBinary() });
const db = {} as IDBDatabase;
const remote = { account: "my-account", server: "here", library: "my-library" };
const identity = { ...remote, device: "browser", epoch: "current" };
const binding = {
  local: "local",
  remote,
  device: identity.device,
  epoch: identity.epoch,
  incarnation: "current-device",
  last_sequence: 4,
};
const action = {
  item: "item:550e8400-e29b-41d4-a716-446655440000",
  target: "Archived",
} as const;
const retry = {
  ...action,
  retry: "operation:550e8400-e29b-41d4-a716-446655440000",
};
const queued = {
  ...action,
  operation: retry.retry,
  sequence: 5,
  bytes: Uint8Array.of(1, 255, 0, 17),
};
const request = { identity, binding, check: vi.fn() };
const post = vi.fn<typeof fetch>();
const token = "synthetic-csrf";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", post);
  vi.mocked(currentSession).mockResolvedValue(identity);
  vi.mocked(csrfFor).mockReturnValue(token);
  vi.mocked(stageArchive).mockResolvedValue(queued);
  vi.mocked(readPendingArchive).mockResolvedValue(queued);
  vi.mocked(confirmArchive).mockResolvedValue("Accepted");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("sends the exact saved request and retries only on an explicit second action", async () => {
  const reply = Uint8Array.of(32, 10, 128);
  post
    .mockRejectedValueOnce(Error("lost"))
    .mockResolvedValueOnce(new Response(reply));
  await expect(deliverArchive(db, request, action)).rejects.toThrow("lost");
  expect(confirmArchive).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledOnce();
  await expect(deliverArchive(db, request, retry)).resolves.toBe("Accepted");
  expect(stageArchive).toHaveBeenCalledOnce();
  expect(readPendingArchive).toHaveBeenCalledOnce();
  expect(currentSession).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledTimes(2);
  for (const [path, init] of post.mock.calls) {
    expect(path).toBe("/v2/mutations");
    expect(init).toMatchObject({
      body: queued.bytes,
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
    });
    expect(init?.body).not.toBe(queued.bytes);
  }
  expect(confirmArchive).toHaveBeenCalledWith(
    db,
    binding,
    expect.objectContaining({
      operation: queued.operation,
      replyBytes: reply,
    }),
  );
});

it("never converts an obsolete retry into a new action or a different pending send", async () => {
  vi.mocked(readPendingArchive)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({ ...queued, operation: "second" })
    .mockResolvedValueOnce({ ...queued, item: "another" })
    .mockResolvedValueOnce({ ...queued, target: "Inbox" });
  for (let index = 0; index < 4; index++)
    await expect(deliverArchive(db, request, retry)).rejects.toThrow("changed");
  expect(post).not.toHaveBeenCalled();
  expect(stageArchive).not.toHaveBeenCalled();
});

it.each(["device", "account", "epoch", "server", "library"])(
  "refuses a mismatched mounted %s before reserving an operation",
  async (field) => {
    const changed = { ...request, identity: { ...identity, [field]: "other" } };
    await expect(deliverArchive(db, changed, action)).rejects.toBeInstanceOf(
      SessionRejected,
    );
    expect(stageArchive).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  },
);

it("retains the pending entry on non-200, missing or oversized responses", async () => {
  const oversized = new Uint8Array(4097);
  for (const response of [
    new Response("pending", { status: 202 }),
    new Response("error", { status: 500 }),
    new Response(null),
    new Response(oversized),
  ]) {
    post.mockResolvedValueOnce(response);
    await expect(deliverArchive(db, request, retry)).rejects.toBeDefined();
  }
  post.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(deliverArchive(db, request, retry)).rejects.toBeInstanceOf(
    SessionRejected,
  );
  expect(confirmArchive).not.toHaveBeenCalled();
});

it("refuses a changed device grant before sending or while reading the result", async () => {
  vi.mocked(readPendingArchive).mockImplementationOnce(async () => {
    vi.mocked(csrfFor).mockReturnValue("changed");
    return Promise.resolve(queued);
  });
  await expect(deliverArchive(db, request, retry)).rejects.toThrow("changed");
  expect(post).not.toHaveBeenCalled();
  vi.mocked(csrfFor).mockReturnValue(token);
  post.mockImplementationOnce(async () => {
    vi.mocked(csrfFor).mockReturnValue(undefined);
    return Promise.resolve(new Response("reply"));
  });
  await expect(deliverArchive(db, request, retry)).rejects.toThrow("changed");
  expect(confirmArchive).not.toHaveBeenCalled();
});

it("cancels a stalled response body without consuming the pending edit", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  post.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
  const stopped = expect(deliverArchive(db, request, retry)).rejects.toThrow(
    "timed out",
  );
  await vi.advanceTimersByTimeAsync(15_001);
  await stopped;
  expect(cancel).toHaveBeenCalledOnce();
  expect(confirmArchive).not.toHaveBeenCalled();
});
