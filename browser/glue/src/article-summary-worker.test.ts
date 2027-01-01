import { afterEach, expect, it, vi } from "vitest";

const { initialize, summarize } = vi.hoisted(() => ({
  initialize: vi.fn(),
  summarize: vi.fn(),
}));
vi.mock("../../../target/browser-store/openpaper_browser", () => ({
  default: initialize,
  article_summary_ranges: summarize,
}));

/** Install the entry's message handler against an isolated dedicated-worker global.
 * @returns Its incoming callback and observable outgoing messages.
 */
async function setup() {
  const scope = {
    onmessage: vi.fn<(event: { data: unknown }) => Promise<void>>(),
    postMessage: vi.fn(),
  };
  vi.stubGlobal("self", scope);
  initialize.mockResolvedValue(undefined);
  summarize.mockReturnValue(new Uint32Array());
  vi.resetModules();
  await import("./article-summary-worker");
  return { scope, receive: scope.onmessage };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("initializes packaged Wasm and returns only ranked scalar ranges from the exact text", async () => {
  const { scope, receive } = await setup();
  const text = "🌙 measured marsh water.";
  const result = new Uint32Array([0, 22]);
  summarize.mockReturnValueOnce(result);
  await receive({ data: text });
  expect(initialize).toHaveBeenCalledExactlyOnceWith();
  expect(summarize).toHaveBeenCalledExactlyOnceWith(text);
  expect(scope.postMessage).toHaveBeenCalledExactlyOnceWith({
    ok: true,
    result,
  });
  expect(scope.onmessage).toBeNull();
});

it("preserves an empty successful result vector", async () => {
  const { scope, receive } = await setup();
  await receive({ data: "heading" });
  expect(scope.postMessage).toHaveBeenCalledExactlyOnceWith({
    ok: true,
    result: new Uint32Array(),
  });
});

it.each([
  undefined,
  null,
  { text: "words" },
  String.fromCharCode(0xd800),
  String.fromCharCode(0xdc00),
])("rejects invalid text without initializing Wasm", async (data) => {
  const { scope, receive } = await setup();
  await receive({ data });
  expect(initialize).not.toHaveBeenCalled();
  expect(summarize).not.toHaveBeenCalled();
  expect(scope.postMessage).toHaveBeenCalledExactlyOnceWith({ ok: false });
});

it("reports loading and ranking failures without details", async () => {
  const first = await setup();
  initialize.mockRejectedValueOnce(Error("private"));
  await first.receive({ data: "words" });
  expect(summarize).not.toHaveBeenCalled();
  expect(first.scope.postMessage).toHaveBeenCalledExactlyOnceWith({
    ok: false,
  });
  const second = await setup();
  summarize.mockImplementationOnce(() => {
    throw Error("private");
  });
  await second.receive({ data: "words" });
  expect(second.scope.postMessage).toHaveBeenCalledExactlyOnceWith({
    ok: false,
  });
});
