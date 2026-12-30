import { afterEach, expect, it, vi } from "vitest";
import type { PositionConnector, ReadingNavigation } from "./reading-position";
import { viewport } from "./reading-position-fixture";
import { setup as pacedViewport } from "./paced-reading-fixture";

type Controls = Parameters<PositionConnector>[0];
const key = "original-revision";

/** Bind a movement observer with only scalar operations and a teardown probe.
 * @returns The connector and its recorded operations.
 */
function subscriber() {
  const move = vi.fn<(offset: number) => void>();
  const stop = vi.fn();
  let controls!: Controls;
  const connect = vi.fn<PositionConnector>((source) => {
    controls = source;
    return { move, stop };
  });
  return { connect, move, stop, controls: () => controls };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("restores an exact Unicode scalar without echoing delayed scroll events", () => {
  vi.useFakeTimers();
  const view = viewport("20");
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  const stop = view.bind(key);
  expect(peer.connect).toHaveBeenCalledOnce();
  expect(Object.keys(peer.controls())).toEqual(["current", "resume"]);
  const { current, resume } = peer.controls();
  expect(current()).toBe(20);
  expect(peer.move).not.toHaveBeenCalled();
  expect(resume(41)).toBe(true);
  expect(view.range.setEnd).toHaveBeenCalledWith(view.body.firstChild, 53);
  expect(view.write).toHaveBeenLastCalledWith(key, "41");
  expect(view.indicator.textContent).toBe("Reading progress: 40%");
  expect(view.estimate.textContent).toContain("0 min");
  view.scroll(40);
  vi.runAllTimers();
  expect(current()).toBe(41);
  expect(resume(0)).toBe(true);
  view.scroll(0);
  expect(current()).toBe(0);
  expect(view.indicator.textContent).toBe("Reading progress: 0%");
  expect(view.estimate.textContent).toContain("under 1 min");
  expect(view.write).toHaveBeenLastCalledWith(key, "0");
  stop();
  expect(peer.move).not.toHaveBeenCalled();
  expect(peer.stop).toHaveBeenCalledOnce();
});

it("flushes overlapping local movement before and instead of accepting a late resume", () => {
  vi.useFakeTimers();
  const view = viewport("20");
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  const { current, resume } = peer.controls();
  view.body.scrollTop = 40;
  expect(resume(11)).toBe(false);
  expect(current()).toBe(40);
  expect(peer.move).toHaveBeenCalledExactlyOnceWith(40);
  view.scroll(50);
  expect(resume(13)).toBe(false);
  expect(peer.move).toHaveBeenLastCalledWith(50);
  expect(view.write).toHaveBeenLastCalledWith(key, "50");
  expect(resume(13)).toBe(true);
  vi.runAllTimers();
  expect(current()).toBe(13);
  expect(view.write).toHaveBeenLastCalledWith(key, "13");
  expect(peer.move).toHaveBeenCalledTimes(2);
  view.body.scrollTop = 60;
  expect(current()).toBe(60);
  expect(peer.move).toHaveBeenLastCalledWith(60);
  close();
});

it("settles the resumed anchor before refreshing the progress callback", () => {
  const view = viewport(null);
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  const { current, resume } = peer.controls();
  view.onProgress.mockImplementation(() => current());
  expect(resume(41)).toBe(true);
  expect(current()).toBe(41);
  expect(peer.move).not.toHaveBeenCalled();
  close();
});

it("rejects invalid scalars and keeps exact anchors in fully visible or clamped layouts", () => {
  const view = viewport(null, null, "😀e\u0301\n".repeat(5));
  view.body.clampScroll = true;
  view.body.scrollHeight = view.body.clientHeight;
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  const stop = view.bind(key);
  const { current, resume } = peer.controls();
  for (const invalid of [-1, 20, 21, 1.5, NaN, Infinity]) {
    expect(resume(invalid)).toBe(false);
  }
  expect(resume(19)).toBe(true);
  expect(view.body.scrollTop).toBe(0);
  expect(current()).toBe(19);
  expect(resume(2)).toBe(true);
  expect(view.range.setEnd).toHaveBeenCalledWith(view.body.firstChild, 4);
  expect(current()).toBe(2);
  expect(view.write).toHaveBeenLastCalledWith(key, "2");
  expect(peer.move).not.toHaveBeenCalled();
  stop();
});

it("keeps the exact final scalar when the scrolling viewport clamps the seek", () => {
  const view = viewport(null);
  view.body.clampScroll = true;
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  const { current, resume } = peer.controls();
  expect(resume(119)).toBe(true);
  expect(view.body.scrollTop).toBe(100);
  view.scroll(100);
  expect(current()).toBe(119);
  expect(peer.move).not.toHaveBeenCalled();
  close();
});

it("emits intentional scroll, navigation and pagehide checkpoints once", () => {
  vi.useFakeTimers();
  const view = viewport(null);
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  let nav!: ReadingNavigation;
  const close = view.bind(key, undefined, (source) => {
    nav = source;
    return vi.fn();
  });
  view.scroll(30);
  view.scroll(40);
  expect(peer.move).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(peer.move).toHaveBeenCalledExactlyOnceWith(40);
  nav.seek(41);
  expect(peer.move).toHaveBeenLastCalledWith(41);
  nav.seek(41);
  view.scroll(40);
  vi.runAllTimers();
  expect(peer.move).toHaveBeenCalledTimes(2);
  nav.seek(0);
  expect(peer.move).toHaveBeenLastCalledWith(0);
  view.body.scrollTop = 30;
  view.window.dispatchEvent(new Event("pagehide"));
  expect(peer.move).toHaveBeenLastCalledWith(30);
  close();
  close();
  expect(peer.stop).toHaveBeenCalledOnce();
  expect(peer.move.mock.calls).toEqual([[40], [41], [0], [30]]);
});

it("ignores geometry, typography and print scrolling and disarms retired callbacks", () => {
  vi.useFakeTimers();
  const view = viewport("20");
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  const stop = view.bind(key);
  const { current, resume } = peer.controls();
  view.body.clientWidth = 50;
  view.callbacks[0]?.();
  view.scroll(40);
  view.button.onclick?.();
  const media = view.window.matchMedia();
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  view.body.clientHeight = view.body.scrollHeight;
  view.scroll(0);
  expect(resume(5)).toBe(false);
  expect(current()).toBe(20);
  media.matches = false;
  view.body.clientHeight = 20;
  media.dispatchEvent(new Event("change"));
  view.body.dispatchEvent(new Event("scroll"));
  vi.runAllTimers();
  expect(current()).toBe(20);
  expect(peer.move).not.toHaveBeenCalled();
  view.body.isConnected = false;
  expect(resume(1)).toBe(false);
  view.callbacks.at(-1)?.();
  stop();
  view.body.isConnected = true;
  expect(resume(1)).toBe(false);
  expect(current()).toBe(20);
  expect(peer.move).not.toHaveBeenCalled();
  expect(peer.stop).toHaveBeenCalledOnce();
});

it("does not attach without an available nonempty keyed and active viewport", () => {
  const peer = subscriber();
  const view = viewport(null, null, "");
  view.subscription.connect = peer.connect;
  view.bind(key)();
  expect(peer.connect).not.toHaveBeenCalled();
  const active = viewport(null);
  active.subscription.connect = peer.connect;
  active.bind()();
  active.bind("")();
  active.body.isConnected = false;
  active.bind(key)();
  active.body.isConnected = true;
  active.body.clientHeight = 0;
  active.bind(key)();
  active.body.clientHeight = 20;
  active.body.clientWidth = 0;
  active.bind(key)();
  active.body.clientWidth = 100;
  active.window.matchMedia().matches = true;
  active.bind(key)();
  expect(peer.connect).not.toHaveBeenCalled();
});

it("suppresses print lifecycle scrolling even without a media transition", () => {
  const view = viewport("20");
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key);
  const { current, resume } = peer.controls();
  view.window.dispatchEvent(new Event("beforeprint"));
  view.scroll(0);
  expect(resume(5)).toBe(false);
  expect(current()).toBe(20);
  view.window.dispatchEvent(new Event("afterprint"));
  view.scroll(20);
  expect(current()).toBe(20);
  expect(peer.move).not.toHaveBeenCalled();
  close();
});

it("permits an immediate resume during attachment and tears down once", () => {
  const view = viewport("20");
  const move = vi.fn();
  const stop = vi.fn();
  view.subscription.connect = (source) => {
    expect(source.current()).toBe(20);
    expect(source.resume(0)).toBe(true);
    return { move, stop };
  };
  const close = view.bind(key);
  close();
  close();
  expect(view.write).toHaveBeenCalledExactlyOnceWith(key, "0");
  expect(move).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledOnce();
});

it("records movement even if local preference storage is blocked", () => {
  const view = viewport(null);
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  view.write.mockImplementation(() => {
    throw Error("Storage blocked");
  });
  const close = view.bind(key);
  view.scroll(30);
  expect(peer.controls().current()).toBe(30);
  expect(peer.move).toHaveBeenCalledExactlyOnceWith(30);
  expect(peer.controls().resume(5)).toBe(true);
  close();
  expect(peer.move).toHaveBeenCalledOnce();
});

it("emits the last displayed paced word before stopping and refuses resume during retirement", () => {
  const pace = pacedViewport("600");
  const view = viewport("7", null, "First <literal> مرحبا Last");
  Object.assign(pace.doc, { createRange: () => view.range, body: view.body });
  vi.stubGlobal("document", pace.doc);
  const peer = subscriber();
  view.subscription.connect = peer.connect;
  const close = view.bind(key, undefined, (source) =>
    pace.pace.bind({
      ...pace.options,
      current: source.current,
      seek: source.seek,
    }),
  );
  peer.move.mockImplementation(() => {
    expect(peer.controls().resume(0)).toBe(false);
  });
  pace.expand(true);
  pace.play.onclick?.();
  vi.advanceTimersByTime(100);
  expect(pace.word.textContent).toBe("مرحبا");
  view.body.isConnected = pace.panel.isConnected = false;
  view.callbacks.at(-1)?.();
  close();
  expect(peer.move).toHaveBeenCalledExactlyOnceWith(16);
  expect(peer.stop).toHaveBeenCalledOnce();
  expect(peer.move.mock.invocationCallOrder[0]).toBeLessThan(
    peer.stop.mock.invocationCallOrder[0] ?? 0,
  );
  expect(peer.controls().resume(0)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
