import { afterEach, expect, it, vi } from "vitest";
import {
  articleAnnotationTransport,
  type AnnotationAssignment,
} from "./article-annotation-transport";
import {
  article,
  assignment,
  capabilities,
  changesRoute,
  deletion,
  entry,
  feature,
  mockAnnotationService,
  page,
  receipt,
  scope,
  second,
  setRoute,
  tombstone,
} from "./article-annotation-transport-fixture";
import {
  ambiguousCapabilities,
  capability,
} from "./favorites-transport-fixture";

afterEach(() => vi.unstubAllGlobals());

it("negotiates then exchanges exactly scoped, verified pages and conditional assignments", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  expect(transport).toBeDefined();
  expect(service.posts()).toEqual([]);
  expect(service.fetcher.mock.calls.map(([path]) => path)).toEqual([
    "/v1/session",
    "/v1/capabilities",
    "/v1/session",
  ]);
  service.post.mockResolvedValueOnce(Response.json(page));
  expect(await transport?.changes(0)).toEqual(page);
  const last = { ...page, after: 1, entries: [tombstone], more: false };
  service.post.mockResolvedValueOnce(Response.json(last));
  expect(await transport?.changes(1)).toEqual(last);
  expect(await transport?.set(assignment)).toEqual(entry);
  service.post.mockResolvedValueOnce(
    Response.json({ ...scope, entry: tombstone }),
  );
  expect(await transport?.set(deletion)).toEqual(tombstone);
  expect(service.enroll).toHaveBeenCalledWith(1);
  expect(service.bodies()).toEqual([
    [changesRoute, { ...scope, after: 0 }],
    [changesRoute, { ...scope, after: 1 }],
    [setRoute, { ...scope, ...assignment }],
    [setRoute, { ...scope, ...deletion }],
  ]);
  for (const [, init] of service.posts()) {
    expect(init).toMatchObject({
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": "grant" },
    });
    expect(init?.headers).not.toHaveProperty("Openpaper-Replica");
  }
});

it("pins article and operation before the first asynchronous boundary", async () => {
  const service = mockAnnotationService();
  const chosenArticle = structuredClone(article);
  const negotiation = articleAnnotationTransport(
    service.selected,
    chosenArticle,
    service.enroll,
  );
  chosenArticle.text = "different";
  chosenArticle.ref.digest = "wrong";
  const transport = await negotiation;
  const chosenAssignment = { ...assignment };
  const pending = transport?.set(chosenAssignment);
  chosenAssignment.note = "changed";
  expect(await pending).toEqual(entry);
  expect(service.bodies()).toEqual([[setRoute, { ...scope, ...assignment }]]);
});

it("returns unsupported only for a verified older service", async () => {
  const service = mockAnnotationService();
  const negotiate = () =>
    articleAnnotationTransport(service.selected, article, service.enroll);
  for (const missing of [
    new Response(null, { status: 404 }),
    Response.json(capability),
    Response.json({ ...capabilities, features: [feature + "0"] }),
  ]) {
    service.capability.mockResolvedValueOnce(missing);
    await expect(negotiate()).resolves.toBeUndefined();
  }
  for (const invalid of [
    Response.json({ ...capabilities, server: "other" }),
    Response.json({ ...capabilities, features: [feature, 0] }),
    ...ambiguousCapabilities.map((raw) => new Response(raw)),
    new Response(new Uint8Array([255])),
    new Response(JSON.stringify(capabilities).padEnd(32769, " ")),
    new Response("{"),
  ]) {
    service.capability.mockResolvedValueOnce(invalid);
    await expect(negotiate()).rejects.toBeDefined();
  }
  expect(service.posts()).toEqual([]);
});

it("rejects invalid article choices before negotiating or posting", async () => {
  const service = mockAnnotationService();
  const ref = article.ref;
  const bad = [
    { ...article, extra: undefined },
    { ...article, ref: { ...ref, extra: undefined } },
    { ...article, ref: { ...ref, generation: -0 } },
    { ...article, ref: { ...ref, generation: Number.MAX_SAFE_INTEGER + 1 } },
    { ...article, ref: { ...ref, item: 1 } },
    { ...article, ref: { ...ref, [Symbol()]: 1 } },
    { ...article, ref: { ...ref, digest: "bad" } },
    { ...article, text: "\ud800" },
    { ...article, text: "different" },
    { ...article, text: "" },
    { ...article, text: new String(article.text) },
  ];
  for (const chosen of bad) {
    await expect(
      articleAnnotationTransport(
        service.selected,
        chosen as typeof article,
        service.enroll,
      ),
    ).rejects.toBeDefined();
  }
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("rejects malformed identity data and never invokes selection accessors", async () => {
  const service = mockAnnotationService();
  const { binding, identity } = service.selected;
  const getter = vi.fn(() => article.text);
  const accessor = Object.defineProperty({ ...article }, "text", {
    get: getter,
  });
  await expect(
    articleAnnotationTransport(service.selected, accessor, service.enroll),
  ).rejects.toThrow("Invalid article annotations");
  expect(getter).not.toHaveBeenCalled();
  for (const invalid of [
    { ...service.selected, binding: { ...binding, last_sequence: -0 } },
    { ...service.selected, binding: { ...binding, other: undefined } },
    { ...service.selected, identity: { ...identity, epoch: "different" } },
    { ...service.selected, identity: { ...identity, device: 0 } },
  ]) {
    await expect(
      articleAnnotationTransport(
        invalid as typeof service.selected,
        article,
        service.enroll,
      ),
    ).rejects.toBeDefined();
  }
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("rejects unexpected, coercible and lossy operations before any POST", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  for (const after of [
    -0,
    -1,
    2.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    4294967296,
    Number.MAX_SAFE_INTEGER + 1,
    "1",
    null,
    { valueOf: () => 1 },
  ]) {
    await expect(transport?.changes(after as number)).rejects.toBeDefined();
  }
  const invalid = [
    { ...assignment, unexpected: undefined },
    { ...assignment, [Symbol()]: true },
    Object.defineProperty({ ...assignment }, "note", { enumerable: false }),
    {
      ...assignment,
      get note() {
        throw Error("synthetic private");
      },
    },
    { ...assignment, note: "\ud800" },
    { ...assignment, note: new String(assignment.note) },
    { ...assignment, start: -0 },
    { ...assignment, end: Infinity },
    { ...assignment, expected_revision: -0 },
    { ...assignment, expected_revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...assignment, id: 2 },
    { ...assignment, start: null },
    { ...deletion, note: "" },
    { ...deletion, expected_revision: 0 },
    { ...assignment, start: 1, end: 2 },
    { ...assignment, start: 3, end: 2 },
    { ...assignment, note: "a".repeat(16385) },
    { ...assignment, note: undefined },
  ];
  for (const candidate of invalid) {
    await expect(
      transport?.set(candidate as AnnotationAssignment),
    ).rejects.toBeDefined();
  }
  expect(service.posts()).toEqual([]);
});

it("verifies maximum escaped notes, authoritative competitors and page limits using original bytes", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  const note = "\u0000".repeat(16384);
  const largeEntry = { ...entry, revision: 2, note };
  service.post.mockResolvedValueOnce(
    Response.json({ ...scope, entry: largeEntry }),
  );
  expect(await transport?.set({ ...assignment, note })).toEqual(largeEntry);
  expect(service.bodies()).toEqual([
    [setRoute, { ...scope, ...assignment, note }],
  ]);
  service.post.mockResolvedValueOnce(
    Response.json({ ...scope, entry: tombstone }),
  );
  expect(await transport?.set({ ...assignment, expected_revision: 1 })).toEqual(
    tombstone,
  );
  const largePage = {
    ...page,
    entries: [
      largeEntry,
      { ...largeEntry, id: second, revision: 3, start: 5, end: 11 },
    ],
  };
  service.post.mockResolvedValueOnce(
    new Response(JSON.stringify(largePage).padEnd(262144, " ")),
  );
  expect(await transport?.changes(0)).toEqual(largePage);
  service.post.mockResolvedValueOnce(
    new Response(JSON.stringify(largePage).padEnd(262145, " ")),
  );
  await expect(transport?.changes(0)).rejects.toThrow("exceeds");
});

it("rejects malformed or foreign replies, repeated spans and inconsistent revisions", async () => {
  const service = mockAnnotationService();
  const transport = await articleAnnotationTransport(
    service.selected,
    article,
    service.enroll,
  );
  for (const invalid of [
    { ...page, digest: "wrong" },
    { ...page, more: "yes" },
    { ...page, after: 1 },
    { ...page, entries: [] },
    { ...page, entries: [entry, { ...entry, id: second, revision: 2 }] },
    { ...page, entries: [entry, { ...entry, revision: 2, start: 5, end: 11 }] },
    { ...page, entries: [{ ...entry, quote: "private synthetic" }] },
    { ...page, entries: [{ ...entry, revision: 0 }] },
  ]) {
    service.post.mockResolvedValueOnce(Response.json(invalid));
    await expect(transport?.changes(0)).rejects.toBeDefined();
  }
  service.post.mockResolvedValueOnce(
    new Response(
      JSON.stringify(page).replace('"more":', '"more":false,"more":'),
    ),
  );
  await expect(transport?.changes(0)).rejects.toBeDefined();
  for (const invalid of [
    { ...receipt, entry: { ...entry, id: second } },
    { ...receipt, entry: { ...entry, note: "other" } },
    { ...receipt, entry: { ...entry, revision: 0 } },
  ]) {
    service.post.mockResolvedValueOnce(Response.json(invalid));
    await expect(
      transport?.set({ ...assignment, expected_revision: 1 }),
    ).rejects.toBeDefined();
  }
});
