import { afterEach, expect, it, vi } from "vitest";
import { text, store, add } from "./article-highlight-store-fixture";
import { setup, Plaintext } from "./article-highlights-fixture";

const actionLabel = "Highlight selection";
const emptyLabel = "No highlights yet.";
const inlineClass = "article-highlight-context-inline";
const topProperty = "--highlight-context-top";
const contextClass = "article-highlight-context";
const savedLabel = "Highlight saved on this device.";

/** Clear the native range as happens during button activation in some engines.
 * @param fixture - Previously selected source and its native selection probe.
 */
function collapse(fixture: ReturnType<typeof setup>) {
  fixture.selection.rangeCount = 0;
  fixture.selection.isCollapsed = true;
  fixture.document.dispatchEvent(new Event("selectionchange"));
}

/** Wait for the checked image before interacting with a native selection.
 * @returns Mounted reader whose local store is ready to accept additions.
 */
async function ready() {
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get(emptyLabel)).toBeDefined();
  });
  return f;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("preserves a pointer activation when the native range collapses before click", async () => {
  const f = await ready();
  const button = f.host.get(actionLabel);
  const pointer = new Event("pointerdown", { cancelable: true });
  button.dispatchEvent(pointer);
  expect(pointer.defaultPrevented).toBe(true);
  collapse(f);
  expect(button.hidden).toBe(false);
  button.click();
  await vi.waitFor(() => {
    expect(f.host.get(savedLabel)).toBeDefined();
  });
  expect(await store.read()).toEqual([
    expect.objectContaining({ start: 2, end: 8 }),
  ]);
  f.stop();
});

it("retains a tabbed keyboard selection and returns focus to the article after saving", async () => {
  const f = await ready();
  const button = f.host.get(actionLabel);
  f.body.dispatchEvent(
    Object.assign(new Event("keydown"), { key: "Tab", shiftKey: false }),
  );
  collapse(f);
  expect(button.hidden).toBe(false);
  f.document.activeElement = button;
  button.dispatchEvent(new Event("focus"));
  button.click();
  await vi.waitFor(() => {
    expect(f.host.get(savedLabel)).toBeDefined();
  });
  expect(f.body.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(f.navigation.seek).not.toHaveBeenCalled();
  f.stop();
});

it("rejects a changed activation, then accepts the exact second repeated selection", async () => {
  const f = await ready();
  const button = f.host.get(actionLabel);
  button.dispatchEvent(new Event("pointerdown", { cancelable: true }));
  f.range.startOffset = 13;
  f.range.endOffset = 19;
  f.document.dispatchEvent(new Event("selectionchange"));
  button.click();
  expect(await store.read()).toEqual([]);
  button.dispatchEvent(new Event("pointerdown", { cancelable: true }));
  button.click();
  await vi.waitFor(() => {
    expect(f.host.get(savedLabel)).toBeDefined();
  });
  expect(await store.read()).toEqual([
    expect.objectContaining({ start: 12, end: 18 }),
  ]);
  f.stop();
});

it("retires changed plaintext rather than retaining highlights from the old node", async () => {
  const f = await ready();
  const button = f.host.get(actionLabel);
  button.dispatchEvent(new Event("pointerdown"));
  f.range.endContainer = new Plaintext(text);
  f.document.dispatchEvent(new Event("selectionchange"));
  expect(button.hidden).toBe(true);
  button.click();
  expect(await store.read()).toEqual([]);
  f.body.firstChild = new Plaintext(text);
  f.notify();
  expect(f.disconnect).toHaveBeenCalledOnce();
  expect(f.host.get("article-highlights").hidden).toBe(true);
  f.stop();
  expect(f.disconnect).toHaveBeenCalledOnce();
});

it("dismisses cancelled and unfocused actions, and recomputes placement inside the viewport", async () => {
  const f = await ready();
  const button = f.host.get(actionLabel);
  const panel = f.host.get(contextClass);
  Object.assign(f.body, { clientHeight: 400, scrollHeight: 900 });
  f.range.getBoundingClientRect = () => ({ top: 420, bottom: 490 });
  window.dispatchEvent(new Event("resize"));
  expect(panel.style.setProperty).toHaveBeenLastCalledWith(
    topProperty,
    "368px",
  );
  f.range.getBoundingClientRect = () => ({ top: 101, bottom: 498 });
  window.dispatchEvent(new Event("scroll"));
  expect(panel.style.setProperty).toHaveBeenLastCalledWith(
    topProperty,
    "448px",
  );
  f.body.getBoundingClientRect = () => ({ top: 800, bottom: 900 });
  window.dispatchEvent(new Event("resize"));
  expect(button.hidden).toBe(true);
  f.body.getBoundingClientRect = () => ({ top: 100, bottom: 500 });
  button.dispatchEvent(new Event("pointerdown"));
  button.dispatchEvent(new Event("pointercancel"));
  button.dispatchEvent(new Event("blur"));
  f.document.dispatchEvent(new Event("pointerup"));
  f.document.dispatchEvent(new Event("pointerdown"));
  f.document.dispatchEvent(new Event("focusin"));
  f.body.dispatchEvent(
    Object.assign(new Event("keydown"), { key: "Tab", shiftKey: true }),
  );
  collapse(f);
  expect(button.hidden).toBe(true);
  expect(await store.read()).toEqual([]);
  f.stop();
});

it("offers actionable duplicate feedback without saving another annotation", async () => {
  await store.change(add);
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get("Edit note")).toBeDefined();
  });
  f.host.get(actionLabel).click();
  await vi.waitFor(() => {
    expect(
      f.host.get("Already highlighted. Open Highlights and notes to edit it."),
    ).toBeDefined();
  });
  expect(await store.read()).toHaveLength(1);
  f.stop();
});

it.each([200, 682])(
  "makes room after a one-line article at %i without covering the selection",
  async (top) => {
    const f = await ready();
    const panel = f.host.get(contextClass);
    const button = f.host.get(actionLabel);
    Object.assign(f.body, { clientHeight: 34, scrollHeight: 34 });
    f.body.getBoundingClientRect = () => ({ top, bottom: top + 34 });
    f.range.getBoundingClientRect = () => ({ top: top + 4, bottom: top + 30 });
    panel.getBoundingClientRect = () => ({
      top: top + 42,
      bottom: top + 86,
      height: 44,
    });
    f.document.dispatchEvent(new Event("selectionchange"));
    expect(button.hidden).toBe(false);
    expect(panel.classList.toggle).toHaveBeenCalledWith(inlineClass, true);
    expect(panel.scrollIntoView).toHaveBeenCalledTimes(top === 682 ? 1 : 0);
    window.dispatchEvent(new Event("scroll"));
    expect(panel.scrollIntoView).toHaveBeenCalledTimes(top === 682 ? 1 : 0);
    f.body.dispatchEvent(Object.assign(new Event("keydown"), { key: "Tab" }));
    collapse(f);
    expect(button.hidden).toBe(false);
    button.dispatchEvent(new Event("focus"));
    button.click();
    await vi.waitFor(() => {
      expect(f.host.get(savedLabel)).toBeDefined();
    });
    expect(await store.read()).toEqual([
      expect.objectContaining({ quote: "repeat" }),
    ]);
    f.stop();
  },
);

it("keeps a clipped two-line excerpt actionable by pointer and hides the action offscreen", async () => {
  const f = await ready();
  const panel = f.host.get(contextClass);
  const button = f.host.get(actionLabel);
  Object.assign(f.body, { clientHeight: 68, scrollHeight: 68 });
  f.body.getBoundingClientRect = () => ({ top: 678, bottom: 746 });
  f.range.getBoundingClientRect = () => ({ top: 682, bottom: 708 });
  f.document.dispatchEvent(new Event("selectionchange"));
  expect(button.hidden).toBe(false);
  f.body.getBoundingClientRect = () => ({ top: -70, bottom: -2 });
  window.dispatchEvent(new Event("scroll"));
  expect(button.hidden).toBe(true);
  f.body.getBoundingClientRect = () => ({ top: 540, bottom: 608 });
  f.range.getBoundingClientRect = () => ({ top: 544, bottom: 604 });
  window.dispatchEvent(new Event("scroll"));
  expect(button.hidden).toBe(false);
  expect(panel.classList.toggle).toHaveBeenCalledWith(inlineClass, true);
  button.dispatchEvent(new Event("pointerdown", { cancelable: true }));
  collapse(f);
  button.click();
  await vi.waitFor(() => {
    expect(f.host.get(savedLabel)).toBeDefined();
  });
  f.stop();
});

it("moves the action after a full seven-line excerpt and floats it for one line", async () => {
  const f = await ready();
  const panel = f.host.get(contextClass);
  Object.assign(f.body, { clientHeight: 238, scrollHeight: 238 });
  f.body.getBoundingClientRect = () => ({ top: 192, bottom: 430 });
  f.range.getBoundingClientRect = () => ({ top: 198, bottom: 424 });
  panel.getBoundingClientRect = () => ({ top: 438, bottom: 498, height: 60 });
  panel.style.setProperty.mockClear();
  f.document.dispatchEvent(new Event("selectionchange"));
  expect(f.host.get(actionLabel).hidden).toBe(false);
  expect(panel.classList.toggle).toHaveBeenCalledWith(inlineClass, true);
  expect(panel.style.setProperty).not.toHaveBeenCalled();
  expect(panel.scrollIntoView).not.toHaveBeenCalled();
  f.range.getBoundingClientRect = () => ({ top: 198, bottom: 220 });
  f.document.dispatchEvent(new Event("selectionchange"));
  expect(panel.style.setProperty).toHaveBeenLastCalledWith(
    topProperty,
    "228px",
  );
  f.stop();
});

it("reveals only the missing space below a visible first line at the bottom edge", async () => {
  const f = await ready();
  const panel = f.host.get(contextClass);
  const button = f.host.get(actionLabel);
  let top = 683.75;
  const scrollBy = vi.fn(({ top: offset }: ScrollToOptions) => {
    top -= offset ?? 0;
  });
  Object.assign(window, { scrollBy });
  Object.assign(f.body, { clientHeight: 238, scrollHeight: 238 });
  f.body.getBoundingClientRect = () => ({ top, bottom: top + 238 });
  f.range.getBoundingClientRect = () => ({ top: top + 6, bottom: top + 28 });
  panel.getBoundingClientRect = () => ({
    top: top + 246,
    bottom: top + 306,
    height: 60,
  });
  f.document.dispatchEvent(new Event("selectionchange"));
  expect(button.hidden).toBe(false);
  expect(scrollBy).toHaveBeenCalledWith(expect.objectContaining({ top: 68 }));
  expect(panel.style.setProperty).toHaveBeenLastCalledWith(
    topProperty,
    "651.75px",
  );
  expect(panel.scrollIntoView).not.toHaveBeenCalled();
  top = 684;
  window.dispatchEvent(new Event("scroll"));
  expect(scrollBy).toHaveBeenCalledOnce();
  top = -40;
  window.dispatchEvent(new Event("scroll"));
  expect(button.hidden).toBe(true);
  expect(scrollBy).toHaveBeenCalledOnce();
  f.stop();
});

it("suppresses a selection outside the scrollable article's visible text", async () => {
  const f = await ready();
  Object.assign(f.body, { clientHeight: 400, scrollHeight: 1200 });
  f.range.getBoundingClientRect = () => ({ top: 506, bottom: 528 });
  window.dispatchEvent(new Event("scroll"));
  expect(f.host.get(actionLabel).hidden).toBe(true);
  f.range.getBoundingClientRect = () => ({ top: 60, bottom: 99 });
  window.dispatchEvent(new Event("scroll"));
  expect(f.host.get(actionLabel).hidden).toBe(true);
  f.stop();
});
