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
  expect(current()).toBe(20);
  expect(peer.move).not.toHaveBeenCalled();
  expect(view.write).not.toHaveBeenCalled();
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
  expect(current()).toBe(20);
  expect(resume(11)).toBe(false);
  expect(view.write).not.toHaveBeenCalled();
  expect(peer.move).not.toHaveBeenCalled();
  expect(resume(11)).toBe(true);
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
