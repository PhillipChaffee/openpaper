import { afterEach, expect, it, vi } from "vitest";
import type { NotesRequest } from "./notes-library-client";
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
vi.mock("./notes-library-source", () => ({ searchNotes: search }));
const request: NotesRequest = {
  database: "reader",
  binding: { local: "selected" } as Binding,
  query: "private",
  offset: 24,
};

/** Load the packaged worker entry against a controlled worker global.
 * @returns Message callback and outgoing replies.
 */
async function setup() {
  const scope = {
    onmessage: vi.fn<(event: { data: NotesRequest }) => Promise<void>>(),
    postMessage: vi.fn(),
  };
  vi.stubGlobal("self", scope);
  open.mockResolvedValue({ close });
  initialize.mockResolvedValue(undefined);
  vi.resetModules();
  await import("./notes-library-worker");
  return scope;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("initializes Wasm, opens its own store, sends the bounded search result and closes", async () => {
  const scope = await setup();
  const result = { rows: [], more: false, partial: true };
  search.mockResolvedValueOnce(result);
  await scope.onmessage({ data: request });
  expect(initialize).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledWith(request.database, expect.any(Function));
  expect(search).toHaveBeenCalledWith(
    { close },
    { binding: request.binding, query: request.query, offset: request.offset },
  );
  expect(scope.postMessage).toHaveBeenCalledWith({ ok: true, result });
  expect(close).toHaveBeenCalledOnce();
});

it("returns no result for invalid queries and safely reports failed scans", async () => {
  const scope = await setup();
  search.mockResolvedValueOnce(undefined);
  await scope.onmessage({ data: request });
  expect(scope.postMessage).toHaveBeenLastCalledWith({
    ok: true,
    result: undefined,
  });
  search.mockRejectedValueOnce(Error("private note"));
  await scope.onmessage({ data: request });
  expect(scope.postMessage).toHaveBeenLastCalledWith({ ok: false });
  expect(close).toHaveBeenCalledTimes(2);
});

it("safely reports unavailable Wasm and blocked or failed storage opens", async () => {
  const scope = await setup();
  initialize.mockRejectedValueOnce(Error("private"));
  await scope.onmessage({ data: request });
  expect(scope.postMessage).toHaveBeenLastCalledWith({ ok: false });
  expect(open).not.toHaveBeenCalled();
  open.mockImplementationOnce((_: string, blocked: () => void) => {
    blocked();
    throw Error("private");
  });
  await scope.onmessage({ data: request });
  expect(scope.postMessage).toHaveBeenLastCalledWith({ ok: false });
  expect(close).not.toHaveBeenCalled();
  expect(scope.postMessage).toHaveBeenCalledTimes(2);
  open.mockImplementationOnce((_: string, blocked: () => void) => {
    blocked();
    blocked();
    return { close };
  });
  await scope.onmessage({ data: request });
  expect(scope.postMessage).toHaveBeenCalledTimes(3);
  expect(search).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
