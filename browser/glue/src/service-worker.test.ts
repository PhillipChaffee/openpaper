const integrity = "sha256-check";
import { expect, it, vi } from "vitest";
import { registerAppCache } from "./service-worker";

const scope = "https://reader.test/app/";
const prefix = "openpaper-scoped-shell/" + encodeURIComponent(scope) + "/";
const manifest = {
  version: "new",
  assets: [{ path: "shell.js", integrity: integrity }],
};
const harness = () => {
  const addAll = vi
    .fn<(requests: Request[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const match = vi
    .fn<(url: string) => Promise<Response | undefined>>()
    .mockResolvedValue(new Response("reader"));
  const remove = vi
    .fn<(name: string) => Promise<boolean>>()
    .mockResolvedValue(true);
  const worker = Object.assign(new EventTarget(), {
    registration: { scope },
    caches: {
      open: () => Promise.resolve({ addAll, match }),
      keys: () =>
        Promise.resolve([
          prefix + "new",
          prefix + "old",
          "openpaper-scoped-shell/" +
            encodeURIComponent(scope + "nested/") +
            "/old",
          "openpaper-shell/legacy",
          "other",
        ]),
      delete: remove,
    },
  });
  const dispatch = (name: string, request?: Request) => {
    const promises: Promise<unknown>[] = [];
    const collect = (value: Promise<unknown>) => {
      promises.push(value);
    };
    worker.dispatchEvent(
      Object.assign(new Event(name), {
        request,
        waitUntil: collect,
        respondWith: collect,
      }),
    );
    return Promise.all(promises);
  };
  return {
    worker: worker as unknown as ServiceWorkerGlobalScope,
    addAll,
    match,
    remove,
    dispatch,
  };
};

it("installs immutable public resources and clears the obsolete shell after activation", async () => {
  const h = harness();
  registerAppCache(h.worker, manifest);
  await h.dispatch("install");
  const req = h.addAll.mock.calls[0]?.[0][0];
  expect(req?.url).toBe(scope + "shell.js");
  expect(req?.credentials).toBe("omit");
  expect(req?.integrity).toBe(integrity);
  const received = await h.dispatch("fetch", new Request(scope + "shell.js"));
  expect(await (received[0] as Response).text()).toBe("reader");
  expect(await h.dispatch("fetch", new Request(scope + "private"))).toEqual([]);
  expect(
    await h.dispatch(
      "fetch",
      new Request(scope + "shell.js", { method: "POST" }),
    ),
  ).toEqual([]);
  h.match.mockResolvedValue(undefined);
  await expect(
    h.dispatch("fetch", new Request(scope + "shell.js")),
  ).rejects.toThrow("unavailable");
  await h.dispatch("activate");
  expect(h.remove.mock.calls).toEqual([[prefix + "old"]]);
});

it("reopens a bookmarked reader section without treating queries or API paths as assets", async () => {
  const h = harness();
  registerAppCache(h.worker, {
    version: "reader",
    assets: [{ path: "./", integrity }],
  });
  const jump = "#library-settings";
  const [reply] = await h.dispatch("fetch", new Request(scope + jump));
  expect(reply).toBeInstanceOf(Response);
  for (const path of ["?account=one", "v1/session", "v2/changes", "../"])
    expect(await h.dispatch("fetch", new Request(scope + path + jump))).toEqual(
      [],
    );
  expect(h.match).toHaveBeenCalledExactlyOnceWith(scope);
});

it.each(["https://elsewhere.test/", "shell.js?query", "shell.js#fragment"])(
  "rejects manifest path %s",
  (path) => {
    expect(() => {
      registerAppCache(harness().worker, {
        ...manifest,
        assets: [{ path, integrity: integrity }],
      });
    }).toThrow("Invalid packaged asset path");
  },
);
