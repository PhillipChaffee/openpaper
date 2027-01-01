import { afterEach, expect, it, vi } from "vitest";
import { store } from "./article-highlight-store-fixture";
import { setup } from "./article-highlights-fixture";

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  {
    screen: 720,
    height: 400,
    start: 675,
    line: 680,
    end: 705,
    shift: 45,
    slot: "668px",
  },
  {
    screen: 460,
    height: 170,
    start: 415,
    line: 421,
    end: 443,
    shift: 43,
    slot: "408px",
  },
  {
    screen: 720,
    height: 400,
    start: -355,
    line: 5,
    end: 30,
    shift: -55,
    slot: "8px",
  },
])(
  "reveals a clear keyboard action on selection in a clipped $height px article at $start",
  async ({ screen, height, start, line, end, shift, slot }) => {
    const f = setup();
    await vi.waitFor(() => {
      expect(f.host.get("No highlights yet.")).toBeDefined();
    });
    const panel = f.host.get("article-highlight-context");
    const button = f.host.get("Highlight selection");
    let offset = 0;
    const scrollBy = vi.fn(({ top }: ScrollToOptions) => {
      offset += top ?? 0;
    });
    Object.assign(window, { scrollBy, innerHeight: screen });
    Object.assign(f.body, { clientHeight: height, scrollHeight: 1200 });
    f.body.getBoundingClientRect = () => ({
      top: start - offset,
      bottom: start + height - offset,
    });
    f.range.getBoundingClientRect = () => ({
      top: line - offset,
      bottom: end - offset,
    });
    window.dispatchEvent(new Event("resize"));
    expect(scrollBy).not.toHaveBeenCalled();
    expect(button.hidden).toBe(true);
    f.document.dispatchEvent(new Event("selectionchange"));
    expect(scrollBy).toHaveBeenCalledWith({ top: shift, behavior: "instant" });
    expect(button.hidden).toBe(false);
    expect(panel.style.setProperty).toHaveBeenLastCalledWith(
      "--highlight-context-top",
      slot,
    );
    expect(panel.scrollIntoView).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("scroll"));
    f.body.dispatchEvent(Object.assign(new Event("keydown"), { key: "Tab" }));
    f.selection.rangeCount = 0;
    f.selection.isCollapsed = true;
    f.document.dispatchEvent(new Event("selectionchange"));
    expect(button.hidden).toBe(false);
    button.dispatchEvent(new Event("focus"));
    button.click();
    await vi.waitFor(() => {
      expect(f.host.get("Highlight saved on this device.")).toBeDefined();
    });
    expect(scrollBy).toHaveBeenCalledOnce();
    expect(await store.read()).toHaveLength(1);
    f.stop();
  },
);
