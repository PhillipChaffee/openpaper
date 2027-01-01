import { afterEach, expect, it, vi } from "vitest";
import { movementSubscriber, viewport } from "./reading-position-fixture";

const key = "original-revision";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("defers a late resume that overlaps a scroll and changed viewport geometry", () => {
  vi.useFakeTimers();
  const view = viewport("20");
  const peer = movementSubscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  const { current, resume } = peer.controls();
  view.body.scrollTop = 30;
  view.body.clientWidth = 50;
  expect(resume(11)).toBe(false);
  expect(view.body.scrollTop).toBe(30);
  expect(current()).toBe(15);
  expect(peer.move).toHaveBeenCalledExactlyOnceWith(15);
  expect(view.write).toHaveBeenCalledExactlyOnceWith(key, "15");
  expect(resume(11)).toBe(true);
  expect(current()).toBe(11);
  close();
});

it("remembers ambiguous movement through a resize and current read until the next resume", () => {
  vi.useFakeTimers();
  const view = viewport("20");
  const peer = movementSubscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  const { current, resume } = peer.controls();
  view.body.scrollTop = 30;
  view.body.clientHeight = 30;
  view.callbacks[0]?.();
  expect(view.body.scrollTop).toBe(30);
  expect(current()).toBe(30);
  expect(resume(11)).toBe(false);
  expect(view.write).toHaveBeenCalledExactlyOnceWith(key, "30");
  expect(peer.move).toHaveBeenCalledExactlyOnceWith(30);
  expect(resume(11)).toBe(true);
  close();
});

it("preserves the first intentional scroll after an unobserved content-height increase", () => {
  vi.useFakeTimers();
  const view = viewport("20");
  const peer = movementSubscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  view.body.glyphSize = 20;
  view.body.scrollHeight = 480;
  view.scroll(100);
  expect(view.body.scrollTop).toBe(100);
  expect(peer.move).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(view.write).toHaveBeenCalledExactlyOnceWith(key, "25");
  expect(peer.move).toHaveBeenCalledExactlyOnceWith(25);
  expect(peer.controls().current()).toBe(25);
  close();
});

it("tolerates a fractional native extent clamp without a movement echo", () => {
  vi.useFakeTimers();
  const view = viewport("100");
  view.body.clampScroll = true;
  const peer = movementSubscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  view.body.glyphSize = 8;
  view.body.scrollHeight = 80;
  view.body.scrollExtentAdjustment = -0.4;
  view.scroll(100);
  expect(view.body.scrollTop).toBe(59.6);
  view.body.dispatchEvent(new Event("scroll"));
  vi.runAllTimers();
  expect(peer.controls().current()).toBe(100);
  expect(peer.move).not.toHaveBeenCalled();
  expect(view.write).not.toHaveBeenCalled();
  close();
});

it("keeps a controlled typography reflow silent when its font changes the extent", () => {
  vi.useFakeTimers();
  const view = viewport("100");
  view.body.clampScroll = true;
  const peer = movementSubscriber();
  view.subscription.connect = peer.connect;
  let reflow!: (change: () => void) => void;
  const close = view.bind(key, {
    panel: {} as HTMLDetailsElement,
    size: {} as HTMLSelectElement,
    bind: (change) => {
      reflow = change;
      return vi.fn();
    },
  });
  reflow(() => {
    view.body.glyphSize = 8;
    view.body.scrollHeight = 80;
    view.body.scrollTop = 100;
  });
  expect(view.body.scrollTop).toBe(60);
  view.body.dispatchEvent(new Event("scroll"));
  vi.runAllTimers();
  expect(peer.controls().current()).toBe(100);
  expect(peer.move).not.toHaveBeenCalled();
  expect(view.write).not.toHaveBeenCalled();
  close();
});

it("silently restores a bottom anchor across same-client-size font reflow and its delayed scroll", () => {
  vi.useFakeTimers();
  const view = viewport("100");
  view.body.clampScroll = true;
  const peer = movementSubscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  const { current, resume } = peer.controls();
  expect(view.body.scrollTop).toBe(100);
  view.body.glyphSize = 8;
  view.body.scrollHeight = 80;
  view.scroll(100);
  vi.runAllTimers();
  expect(view.body.scrollTop).toBe(60);
  expect(current()).toBe(100);
  expect(peer.move).not.toHaveBeenCalled();
  expect(view.write).not.toHaveBeenCalled();
  expect(resume(119)).toBe(true);
  view.body.glyphSize = 7;
  view.body.scrollHeight = 63;
  view.scroll(60);
  vi.runAllTimers();
  expect(current()).toBe(119);
  expect(peer.move).not.toHaveBeenCalled();
  expect(view.write).toHaveBeenCalledExactlyOnceWith(key, "119");
  view.scroll(30);
  expect(current()).toBe(58);
  expect(peer.move).toHaveBeenCalledExactlyOnceWith(58);
  close();
});

it("preserves partial progress through repeated printing when the enlarged viewport fits the article", () => {
  const view = viewport("20");
  view.body.clampScroll = true;
  const peer = movementSubscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  const media = view.window.matchMedia();
  view.body.clientHeight = view.body.scrollHeight;
  view.scroll(0);
  for (const delayedMedia of [false, true]) {
    view.window.dispatchEvent(new Event("beforeprint"));
    media.matches = delayedMedia;
    view.window.dispatchEvent(new Event("afterprint"));
    media.matches = false;
    media.dispatchEvent(new Event("change"));
  }
  expect(view.onProgress).toHaveBeenCalledExactlyOnceWith(20);
  expect(view.meter.value).toBe(100);
  expect(peer.controls().current()).toBe(20);
  expect(peer.move).not.toHaveBeenCalled();
  view.body.clientHeight = 20;
  view.callbacks[0]?.();
  view.scroll(50);
  expect(peer.controls().current()).toBe(50);
  expect(view.onProgress).toHaveBeenLastCalledWith(50);
  close();
});
