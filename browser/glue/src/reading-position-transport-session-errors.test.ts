import { afterEach, expect, it, vi } from "vitest";
import { identity } from "./favorites-transport-fixture";
import {
  assignment,
  mockPositionService,
  receipt,
  ref,
} from "./reading-position-transport-fixture";
import { readingPositionTransport } from "./reading-position-transport";

const malformedGrant = "private-grant-sentinel";
const grantError = "Invalid browser session grant.";
const sessionError = "Could not verify the server session.";

afterEach(() => vi.unstubAllGlobals());

/** Simulate a corrupted grant without changing the confirmed session identity. */
function corruptGrant() {
  vi.stubGlobal("localStorage", { getItem: () => malformedGrant });
}

it("redacts malformed session body text during negotiation and before a position POST", async () => {
  const service = mockPositionService();
  const negotiate = () =>
    readingPositionTransport(service.selected, service.enroll);
  const malformed = () => new Response("private-session-sentinel");
  service.session.mockResolvedValueOnce(malformed());
  await expect(negotiate()).rejects.toThrow(sessionError);
  expect(service.posts()).toEqual([]);
  expect(service.capability).not.toHaveBeenCalled();
  const transport = await negotiate();
  service.session.mockResolvedValueOnce(malformed());
  await expect(transport?.set(assignment)).rejects.toThrow(sessionError);
  expect(service.posts()).toEqual([]);
  service.post.mockImplementationOnce(() => {
    service.session.mockResolvedValueOnce(malformed());
    return Promise.resolve(Response.json(receipt));
  });
  await expect(transport?.get(ref)).rejects.toThrow(sessionError);
  expect(service.posts()).toHaveLength(1);
});

it("redacts a malformed grant before any request and from the live guard", async () => {
  const service = mockPositionService();
  const negotiate = () =>
    readingPositionTransport(service.selected, service.enroll);
  const transport = await negotiate();
  service.fetcher.mockClear();
  corruptGrant();
  await expect(negotiate()).rejects.toThrow(grantError);
  expect(() => transport?.guard()).toThrow(grantError);
  await expect(transport?.get(ref)).rejects.toThrow(grantError);
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("redacts grant parsing failures during cookie verification and the post-response guard", async () => {
  const service = mockPositionService();
  const transport = await readingPositionTransport(
    service.selected,
    service.enroll,
  );
  service.session.mockImplementationOnce(() => {
    corruptGrant();
    return Promise.resolve(Response.json(identity));
  });
  await expect(transport?.set(assignment)).rejects.toThrow(grantError);
  expect(service.posts()).toEqual([]);

  const restored = mockPositionService();
  const fresh = await readingPositionTransport(
    restored.selected,
    restored.enroll,
  );
  restored.post.mockImplementationOnce(() => {
    corruptGrant();
    return Promise.resolve(Response.json(receipt));
  });
  await expect(fresh?.get(ref)).rejects.toThrow(grantError);
  expect(restored.posts()).toHaveLength(1);
});

it("propagates storage and cancellation failures without converting them to parse errors", async () => {
  const service = mockPositionService();
  const controller = new AbortController();
  const selected = { ...service.selected, signal: controller.signal };
  const transport = await readingPositionTransport(selected, service.enroll);
  const storageError = new SyntaxError("Storage failed.");
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw storageError;
    },
  });
  await expect(transport?.get(ref)).rejects.toBe(storageError);
  const stopped = new SyntaxError("Caller canceled.");
  controller.abort(stopped);
  await expect(transport?.set(assignment)).rejects.toBe(stopped);
  expect(service.posts()).toEqual([]);
});
