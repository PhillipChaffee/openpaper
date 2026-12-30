import { afterEach, expect, it, vi } from "vitest";
import {
  ambiguousCapabilities,
  capability,
  identity,
  remote,
} from "./favorites-transport-fixture";
import {
  assignment,
  capabilities,
  entry,
  feature,
  getRoute,
  mockPositionService,
  receipt,
  ref,
  setRoute,
} from "./reading-position-transport-fixture";
import { readingPositionTransport } from "./reading-position-transport";

const privateText = "private text";

afterEach(() => vi.unstubAllGlobals());

it("negotiates the exact capability before exposing verified fixed routes", async () => {
  const service = mockPositionService();
  const transport = await readingPositionTransport(
    service.selected,
    service.enroll,
  );
  expect(service.fetcher.mock.calls.map(([path]) => path).slice(0, 2)).toEqual([
    "/v1/session",
    "/v1/capabilities",
  ]);
  expect(service.fetcher.mock.calls[1]?.[1]).toMatchObject({
    method: "GET",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
  });
  expect(service.posts()).toEqual([]);
  transport?.guard();
  service.post.mockResolvedValueOnce(
    Response.json({
      ...receipt,
      entry: { ...entry, revision: 0, offset: null },
    }),
  );
  expect(await transport?.get(ref)).toEqual({
    ...entry,
    revision: 0,
    offset: null,
  });
  expect(await transport?.get(ref)).toEqual(entry);
  expect(await transport?.set(assignment)).toEqual(entry);
  const { length, ...wireRef } = ref;
  expect(length).toBe(3);
  const expected = { destination: remote, epoch: identity.epoch, ...wireRef };
  expect(
    service.posts().map(([path, init]) => {
      expect(init).toMatchObject({
        credentials: "same-origin",
        redirect: "error",
        cache: "no-store",
        headers: {
          "X-CSRF-Token": "grant",
          "Content-Type": "application/json",
        },
      });
      expect(init?.headers).not.toHaveProperty("Openpaper-Replica");
      return [
        path,
        JSON.parse(
          new TextDecoder().decode(init?.body as Uint8Array),
        ) as unknown,
      ];
    }),
  ).toEqual([
    [getRoute, expected],
    [getRoute, expected],
    [setRoute, { ...expected, expected_revision: 0, offset: 0 }],
  ]);
});

it("returns unsupported for a matching older service but rejects malformed negotiation", async () => {
  const service = mockPositionService();
  const negotiate = () =>
    readingPositionTransport(service.selected, service.enroll);
  for (const older of [
    new Response(null, { status: 404 }),
    Response.json(capability),
    Response.json({ ...capabilities, features: [feature + "0"] }),
  ]) {
    service.capability.mockResolvedValueOnce(older);
    await expect(negotiate()).resolves.toBeUndefined();
  }
  for (const malformed of [
    Response.json({ ...capabilities, version: "v2" }),
    Response.json({ ...capabilities, server: "other" }),
    Response.json({ ...capabilities, library: "other" }),
    Response.json({ ...capabilities, epoch: "other" }),
    Response.json({ ...capabilities, features: [feature, false] }),
    Response.json({ ...capabilities, features: feature }),
    ...ambiguousCapabilities.map((raw) => new Response(raw)),
    new Response(JSON.stringify(capabilities).padEnd(32769, " ")),
    new Response(new Uint8Array([0xff])),
    new Response("{"),
    Response.json(null),
    new Response(null, { status: 503 }),
  ]) {
    service.capability.mockResolvedValueOnce(malformed);
    await expect(negotiate()).rejects.toBeDefined();
  }
  service.capability.mockResolvedValueOnce(
    new Response(JSON.stringify(capabilities).padEnd(32768, " ")),
  );
  await expect(negotiate()).resolves.toBeDefined();
  expect(service.posts()).toEqual([]);
});

it("rejects malformed or wrong-route selections before posting data", async () => {
  const service = mockPositionService();
  const transport = await readingPositionTransport(
    service.selected,
    service.enroll,
  );
  for (const invalidRef of [
    { ...ref, item: privateText },
    { ...ref, generation: 0 },
    { ...ref, length: 0 },
    { ...ref, digest: ref.digest.toUpperCase().replace("6", "F") },
    { ...ref, unexpected: true },
    { ...ref, unexpected: undefined },
    { ...ref, [Symbol("unexpected")]: undefined },
    { ...assignment, expected_revision: undefined, offset: undefined },
    Object.defineProperty({ ...ref }, "unexpected", { value: undefined }),
    assignment,
  ]) {
    await expect(transport?.get(invalidRef)).rejects.toBeDefined();
  }
  for (const invalidAssignment of [
    { ...assignment, expected_revision: -1 },
    { ...assignment, expected_revision: 4294967296 },
    { ...assignment, offset: ref.length },
    { ...assignment, offset: 1.5 },
    { ...assignment, unexpected: privateText },
    { ...assignment, unexpected: undefined },
  ]) {
    await expect(transport?.set(invalidAssignment)).rejects.toBeDefined();
  }
  await expect(transport?.set(ref as typeof assignment)).rejects.toBeDefined();
  await expect(
    transport?.set({
      ...assignment,
      expected_revision: undefined,
      offset: undefined,
    } as unknown as typeof assignment),
  ).rejects.toBeDefined();
  expect(service.posts()).toEqual([]);
});

it("rejects malformed or mismatched replies and stale revisions", async () => {
  const service = mockPositionService();
  const transport = await readingPositionTransport(
    service.selected,
    service.enroll,
  );
  for (const invalid of [
    { ...receipt, destination: { ...remote, account: "other" } },
    { ...receipt, epoch: "other" },
    { ...receipt, entry: { ...entry, item: "other" } },
    { ...receipt, entry: { ...entry, generation: 2 } },
    { ...receipt, entry: { ...entry, digest: "0".repeat(64) } },
    { ...receipt, entry: { ...entry, revision: 0 } },
    { ...receipt, entry: { ...entry, offset: null } },
    { ...receipt, entry: { ...entry, offset: ref.length } },
    { ...receipt, entry: { ...entry, offset: 0.5 } },
    { ...receipt, entry: { ...entry, extra: privateText } },
    { result: "recovery_required" },
  ]) {
    service.post.mockResolvedValueOnce(Response.json(invalid));
    await expect(transport?.get(ref)).rejects.toBeDefined();
  }
  const chosen = { ...assignment, expected_revision: 3, offset: 2 };
  for (const invalidEntry of [
    { ...entry, revision: 0, offset: null },
    { ...entry, revision: 2, offset: chosen.offset },
    { ...entry, revision: 3, offset: 0 },
  ]) {
    service.post.mockResolvedValueOnce(
      Response.json({ ...receipt, entry: invalidEntry }),
    );
    await expect(transport?.set(chosen)).rejects.toBeDefined();
  }
  for (const authoritative of [
    { ...entry, revision: 3, offset: 2 },
    { ...entry, revision: 4, offset: 0 },
  ]) {
    service.post.mockResolvedValueOnce(
      Response.json({ ...receipt, entry: authoritative }),
    );
    await expect(transport?.set(chosen)).resolves.toEqual(authoritative);
  }
});

it.each(["get", "set"] as const)(
  "bounds original %s response bytes and rejects duplicate keys and invalid UTF-8",
  async (route) => {
    const service = mockPositionService();
    const transport = await readingPositionTransport(
      service.selected,
      service.enroll,
    );
    const operate = () =>
      route === "get" ? transport?.get(ref) : transport?.set(assignment);
    service.post.mockResolvedValueOnce(
      new Response(JSON.stringify(receipt).padEnd(4097, " ")),
    );
    await expect(operate()).rejects.toThrow("exceeds the supported size");
    for (const invalid of [
      new Response(
        JSON.stringify(receipt).replace(
          '"revision":1',
          '"revision":1,"revision":1',
        ),
      ),
      new Response(new Uint8Array([0xff])),
      new Response(privateText),
    ]) {
      service.post.mockResolvedValueOnce(invalid);
      await expect(operate()).rejects.toBe(
        "Invalid reading position selection or reply",
      );
    }
    service.post.mockResolvedValueOnce(
      new Response(JSON.stringify(receipt).padEnd(4096, " ")),
    );
    await expect(operate()).resolves.toEqual(entry);
  },
);
