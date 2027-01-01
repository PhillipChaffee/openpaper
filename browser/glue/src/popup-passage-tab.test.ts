import { beforeEach, expect, it, vi } from "vitest";
import { executeScript, query } from "./popup-test-fixture";
import { pinPassageDocument } from "./popup-passage-tab";

const source = "https://example.test/story";
const tab = {
  id: 31,
  windowId: 1,
  incognito: false,
  url: source + "?q#chapter",
  source,
};

beforeEach(() => {
  query.mockResolvedValue([tab]);
  const window = {};
  vi.stubGlobal("window", Object.assign(window, { top: window }));
  vi.stubGlobal("document", { visibilityState: "visible" });
  executeScript.mockImplementation(({ func }) =>
    Promise.resolve([{ result: func() }]),
  );
});

it("pins the top frame with its lifetime when documentIds and navigation are unavailable", async () => {
  const pinned = await pinPassageDocument(tab, () => true);
  expect(pinned?.target).toEqual({ tabId: tab.id });
  expect(pinned?.proof).toMatchObject({
    timeOrigin: performance.timeOrigin,
    entryId: null,
  });
});

it.each(["hidden", "subframe", "missing entry", "missing lifetime"])(
  "refuses an identity probe with a %s document",
  async (reason) => {
    if (reason === "hidden")
      vi.stubGlobal("document", { visibilityState: "hidden" });
    if (reason === "subframe") vi.stubGlobal("window", { top: {} });
    if (reason === "missing entry") Object.assign(window, { navigation: {} });
    if (reason === "missing lifetime")
      vi.stubGlobal("performance", { timeOrigin: 0 });
    await expect(pinPassageDocument(tab, () => true)).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  },
);

it.each(["probe", "query", "changed tab", "missing result"])(
  "discards the pin after cancellation or loss of identity during %s",
  async (reason) => {
    let live = true;
    executeScript.mockImplementationOnce(({ func }) => {
      live = reason !== "probe";
      return Promise.resolve(
        reason === "missing result" ? [] : [{ result: func() }],
      );
    });
    query.mockImplementationOnce(() => {
      live = reason !== "query";
      return Promise.resolve(
        reason === "changed tab" ? [{ ...tab, url: source }] : [tab],
      );
    });
    await expect(pinPassageDocument(tab, () => live)).resolves.toBeNull();
  },
);
