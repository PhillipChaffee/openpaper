import { afterEach, expect, it, vi } from "vitest";
import { bindArticlePrint } from "./article-print";

/**
 * Model browser print signals with independently controllable media and detachment.
 * @returns Observable browser events, DOM state and bound print control.
 */
function setup() {
  const media = Object.assign(new EventTarget(), { matches: false });
  const print = vi.fn();
  const browser = Object.assign(new EventTarget(), {
    matchMedia: () => media,
    print,
  });
  const removeMedia = vi.spyOn(media, "removeEventListener");
  const removeBrowser = vi.spyOn(browser, "removeEventListener");
  const body = {};
  const dom = { activeElement: body, body };
  const observers: Observer[] = [];
  class Observer {
    observe = vi.fn();
    disconnect = vi.fn();
    constructor(public change: () => void) {
      observers.push(this);
    }
  }
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", dom);
  vi.stubGlobal("MutationObserver", Observer);
  const control = {
    hidden: true,
    isConnected: true,
    focus: vi.fn(),
    onclick: () => {},
  };
  const status = { textContent: "" };
  bindArticlePrint(
    control as unknown as HTMLButtonElement,
    status as HTMLElement,
  );
  return {
    media,
    browser,
    print,
    removeMedia,
    removeBrowser,
    dom,
    observers,
    control,
    status,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("restores focus only when the print layout returns to screen", () => {
  const {
    media,
    browser,
    print,
    control,
    observers,
    removeMedia,
    removeBrowser,
  } = setup();
  expect(control.hidden).toBe(false);
  expect(print).not.toHaveBeenCalled();
  control.onclick();
  expect(print).toHaveBeenCalledOnce();
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  browser.dispatchEvent(new Event("afterprint"));
  expect(control.focus).not.toHaveBeenCalled();
  expect(observers[0]?.disconnect).not.toHaveBeenCalled();
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  expect(control.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(observers[0]?.disconnect).toHaveBeenCalledOnce();
  expect(removeMedia).toHaveBeenCalledOnce();
  expect(removeBrowser).toHaveBeenCalledTimes(2);
  browser.dispatchEvent(new Event("afterprint"));
  expect(control.focus).toHaveBeenCalledOnce();
});

it("supersedes unfinished requests and cancels on detachment or page hide", () => {
  const { browser, print, control, observers, removeMedia, removeBrowser } =
    setup();
  control.onclick();
  observers[0]?.change();
  expect(observers[0]?.disconnect).not.toHaveBeenCalled();
  control.onclick();
  expect(print).toHaveBeenCalledTimes(2);
  expect(observers[0]?.disconnect).toHaveBeenCalledOnce();
  expect(removeMedia).toHaveBeenCalledOnce();
  expect(removeBrowser).toHaveBeenCalledTimes(2);
  browser.dispatchEvent(new Event("pagehide"));
  expect(observers[1]?.disconnect).toHaveBeenCalledOnce();
  control.onclick();
  control.isConnected = false;
  observers[2]?.change();
  expect(observers[2]?.disconnect).toHaveBeenCalledOnce();
  expect(removeMedia).toHaveBeenCalledTimes(3);
  expect(removeBrowser).toHaveBeenCalledTimes(6);
  browser.dispatchEvent(new Event("afterprint"));
  expect(control.focus).not.toHaveBeenCalled();
  control.onclick();
  expect(print).toHaveBeenCalledTimes(3);
});

it("cleans up a failed print and never steals a later focus target", () => {
  const {
    browser,
    print,
    control,
    status,
    observers,
    dom,
    removeMedia,
    removeBrowser,
  } = setup();
  print.mockImplementationOnce(() => {
    throw Error("Print unavailable");
  });
  control.onclick();
  expect(status.textContent).toBe("Unable to print this article.");
  expect(observers[0]?.disconnect).toHaveBeenCalledOnce();
  expect(removeMedia).toHaveBeenCalledOnce();
  expect(removeBrowser).toHaveBeenCalledTimes(2);
  control.onclick();
  expect(status.textContent).toBe("");
  dom.activeElement = {};
  browser.dispatchEvent(new Event("afterprint"));
  expect(control.focus).not.toHaveBeenCalled();
  expect(observers[1]?.disconnect).toHaveBeenCalledOnce();
});
