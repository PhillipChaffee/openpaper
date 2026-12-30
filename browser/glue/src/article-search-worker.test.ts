import { afterEach, expect, it, vi } from "vitest";
import type { SearchRequest } from "./article-search-client";
import type { Binding } from "./confirmed";

const { initialize, open, search, close } = vi.hoisted(() => ({
  initialize: vi.fn(),
  open: vi.fn(),
  search: vi.fn(),
  close: vi.fn(),
}));
vi.mock("../../../target/browser-store/openpaper_browser", () => ({
  default: initialize,
}));
vi.mock("./storage", () => ({ openStore: open }));
vi.mock("./resources", () => ({ searchResources: search }));
const request = {
  database: "reader",
  binding: { local: "library" } as Binding,
  query: "words",
};

/**
 * Load the actual worker entry with a controlled worker global.
 * @returns Worker message callback and observed replies.
 */
async function setup() {
  const scope = {
    onmessage: vi.fn<(event: { data: SearchRequest }) => Promise<void>>(),
    postMessage: vi.fn(),
  };
  vi.stubGlobal("self", scope);
  open.mockResolvedValue({ close });
  initialize.mockResolvedValue(undefined);
  vi.resetModules();
  await import("./article-search-worker");
  return scope;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("opens the worker's own scoped store and returns only the matching metadata", async () => {
  const scope = await setup();
  const result = {
    matches: ["id"],
    folders: [],
    summaries: [
      {
        id: "id",
        title: "Title",
        url: null,
        lifecycle: "Archived",
        generation: 1,
        folder: null,
        wordCount: 1,
      },
    ],
  };
  search.mockResolvedValueOnce(result);
  await scope.onmessage({ data: request });
  expect(initialize).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledWith(request.database, expect.any(Function));
  expect(search).toHaveBeenCalledWith(
    { close },
    request.binding,
    request.query,
  );
  expect(scope.postMessage).toHaveBeenCalledWith({ ok: true, result });
  expect(close).toHaveBeenCalledOnce();
});

it("closes the database after errors and reports failures without exception details", async () => {
  const scope = await setup();
  search.mockRejectedValueOnce(Error("checkpoint failure"));
  await scope.onmessage({ data: request });
  expect(close).toHaveBeenCalledOnce();
  expect(scope.postMessage).toHaveBeenCalledWith({ ok: false });
});
