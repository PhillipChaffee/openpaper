import { afterEach, expect, it, vi } from "vitest";
import { articleAnnotationTransport } from "./article-annotation-transport";
import {
  article,
  assignment,
  entry,
  mockAnnotationService,
  scope,
  setRoute,
} from "./article-annotation-transport-fixture";

const invalid = "Invalid article annotations";
const changed = "Library selection changed";
const foreignAccount = "account:550e8400-e29b-41d4-a716-446655440001";

afterEach(() => vi.unstubAllGlobals());

it("rejects identity and binding getters switching replicas before enrollment", async () => {
  const service = mockAnnotationService();
  const firstBinding = structuredClone(service.selected.binding);
  const firstIdentity = structuredClone(service.selected.identity);
  firstBinding.remote.account = foreignAccount;
  firstIdentity.account = foreignAccount;
  const binding = vi
    .fn(() => service.selected.binding)
    .mockReturnValueOnce(firstBinding);
  const identity = vi
    .fn(() => service.selected.identity)
    .mockReturnValueOnce(firstIdentity);
  const switched = Object.defineProperties(
    { ...service.selected },
    {
      binding: { enumerable: true, get: binding },
      identity: { enumerable: true, get: identity },
    },
  );
  await expect(
    articleAnnotationTransport(switched, article, service.enroll),
  ).rejects.toThrow(invalid);
  expect(binding).not.toHaveBeenCalled();
  expect(identity).not.toHaveBeenCalled();
  expect(service.enroll).not.toHaveBeenCalled();
  expect(service.fetcher).not.toHaveBeenCalled();
});

it.each(["binding", "identity"] as const)(
  "requires the %s own data field",
  async (key) => {
    const service = mockAnnotationService();
    const getter = vi.fn(() => service.selected[key]);
    const selected = Object.defineProperty({ ...service.selected }, key, {
      get: getter,
    });
    await expect(
      articleAnnotationTransport(selected, article, service.enroll),
    ).rejects.toThrow(invalid);
    expect(getter).not.toHaveBeenCalled();
    expect(service.enroll).not.toHaveBeenCalled();
    expect(service.fetcher).not.toHaveBeenCalled();
  },
);

it.each(["binding", "identity"] as const)(
  "retires transport when the %s becomes an accessor",
  async (key) => {
    const service = mockAnnotationService();
    const transport = await articleAnnotationTransport(
      service.selected,
      article,
      service.enroll,
    );
    const original = service.selected[key];
    const getter = vi.fn(() => original);
    Object.defineProperty(service.selected, key, { get: getter });
    expect(() => transport?.guard()).toThrow(changed);
    await expect(transport?.set(assignment)).rejects.toThrow(changed);
    expect(getter).not.toHaveBeenCalled();
    expect(service.posts()).toEqual([]);
  },
);

it("uses the same own data selection for the proof and wire even if property reads differ", async () => {
  const service = mockAnnotationService();
  const otherBinding = structuredClone(service.selected.binding);
  const otherIdentity = structuredClone(service.selected.identity);
  otherBinding.remote.account = foreignAccount;
  otherIdentity.account = foreignAccount;
  const readReplica = vi.fn();
  const selected = new Proxy(service.selected, {
    get(target, key, receiver) {
      if (key === "binding" || key === "identity") {
        readReplica();
        return key === "binding" ? otherBinding : otherIdentity;
      }
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  const transport = await articleAnnotationTransport(
    selected,
    article,
    service.enroll,
  );
  expect(await transport?.set(assignment)).toEqual(entry);
  expect(readReplica).not.toHaveBeenCalled();
  expect(service.bodies()).toEqual([[setRoute, { ...scope, ...assignment }]]);
});
