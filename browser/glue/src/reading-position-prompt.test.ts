import { afterEach, expect, it, vi } from "vitest";
import { positionPrompt, type PositionReader } from "./reading-position-prompt";
import { viewport } from "./reading-position-fixture";
import { Control } from "./paced-reading-fixture";
import type { ReadingNavigation } from "./reading-position";

const key = "revision";
const identity = { item: "article", generation: 7, digest: "a".repeat(64) };

/** Mount the actual position binding with instrumented remote offers and geometry.
 * @returns Prompt actions, navigation and observed storage and peer operations.
 */
function opening() {
  vi.useFakeTimers();
  const view = viewport("20");
  const host = new Control("div");
  Object.assign(document, { createElement: (tag: string) => new Control(tag) });
  const move = vi.fn();
  const stop = vi.fn();
  let remote!: Parameters<PositionReader["connect"]>[1];
  const connect = vi.fn<PositionReader["connect"]>((_ref, reader) => {
    remote = reader;
    return { move, stop };
  });
  view.subscription.connect = positionPrompt(
    host as unknown as HTMLElement,
    identity,
    { connect },
  );
  let navigation!: ReadingNavigation;
  const close = view.bind(key, undefined, (source) => {
    navigation = source;
    return vi.fn();
  });
  const [prompt, announcement] = host.children;
  const [resume, stay] = host.find("button");
  if (!prompt || !resume || !stay || !announcement)
    throw Error("Missing resume controls");
  return {
    view,
    connect,
    move,
    stop,
    remote,
    close,
    prompt,
    announcement,
    resume,
    stay,
    navigation,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("offers an exact scalar as an inline choice without changing focus or sending an echo", () => {
  const {
    view,
    remote,
    connect,
    move,
    prompt,
    announcement,
    resume,
    stay,
    close,
  } = opening();
  expect(connect).toHaveBeenCalledExactlyOnceWith(
    { ...identity, length: 120 },
    expect.anything(),
  );
  expect(prompt.hidden).toBe(true);
  expect(announcement.attributes.get("role")).toBe("status");
  expect(announcement.attributes.get("aria-live")).toBe("polite");
  expect(announcement.textContent).toBe("");
  expect(resume.textContent).toBe("Resume from other device");
  expect(stay.textContent).toBe("Stay here");
  remote.offer(null);
  remote.offer(20);
  expect(prompt.hidden).toBe(true);
  remote.offer(41);
  expect(prompt.hidden).toBe(false);
  expect(announcement.textContent).toMatch(/another device/iu);
  expect(remote.current()).toBe(20);
  expect(resume.focus).not.toHaveBeenCalled();
  expect(view.write).not.toHaveBeenCalled();
  resume.onclick?.();
  expect(prompt.hidden).toBe(true);
  expect(announcement.textContent).toBe("");
  expect(view.range.setEnd).toHaveBeenCalledWith(view.body.firstChild, 53);
  expect(view.write).toHaveBeenCalledExactlyOnceWith(key, "41");
  expect(remote.current()).toBe(41);
  view.scroll(40);
  vi.runAllTimers();
  expect(move).not.toHaveBeenCalled();
  remote.offer(50);
  expect(prompt.hidden).toBe(true);
  close();
});

it("supports withdrawal, fresh offers, and explicitly resuming at zero", () => {
  const { remote, prompt, resume, view, move, close } = opening();
  remote.offer(90);
  expect(prompt.hidden).toBe(false);
  const obsolete = resume.onclick;
  remote.offer(null);
  expect(prompt.hidden).toBe(true);
  remote.offer(90);
  obsolete?.();
  expect(remote.current()).toBe(20);
  expect(view.write).not.toHaveBeenCalled();
  remote.offer(0);
  expect(prompt.hidden).toBe(false);
  resume.onclick?.();
  expect(remote.current()).toBe(0);
  expect(view.write).toHaveBeenCalledExactlyOnceWith(key, "0");
  expect(move).not.toHaveBeenCalled();
  close();
});

it("ignores offers and captured actions after detachment even before the binding stops", () => {
  const { remote, prompt, stay, resume, view, move, stop, close } = opening();
  remote.offer(80);
  const delayedResume = resume.onclick;
  const delayedStay = stay.onclick;
  prompt.isConnected = false;
  view.body.isConnected = false;
  remote.offer(10);
  delayedResume?.();
  delayedStay?.();
  expect(remote.current()).toBe(20);
  expect(view.write).not.toHaveBeenCalled();
  close();
  expect(prompt.hidden).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
  expect(move).not.toHaveBeenCalled();
});

it("rejects invalid and equal offsets, and staying leaves the local coordinate untouched", () => {
  const { remote, prompt, resume, stay, view, move, close } = opening();
  remote.offer(10);
  remote.offer(20);
  expect(prompt.hidden).toBe(true);
  for (const invalid of [-1, 120, 1.5, Infinity, NaN]) remote.offer(invalid);
  expect(prompt.hidden).toBe(true);
  remote.offer(30);
  const delayedResume = resume.onclick;
  stay.onclick?.();
  delayedResume?.();
  remote.offer(40);
  expect(prompt.hidden).toBe(true);
  expect(remote.current()).toBe(20);
  expect(view.write).not.toHaveBeenCalled();
  expect(move).not.toHaveBeenCalled();
  close();
});

it("fences an intervening movement both when offering and when accepting", () => {
  const first = opening();
  first.view.body.scrollTop = 40;
  first.remote.offer(80);
  expect(first.prompt.hidden).toBe(true);
  expect(first.move).toHaveBeenCalledExactlyOnceWith(40);
  first.close();

  const second = opening();
  second.remote.offer(80);
  second.view.body.scrollTop = 50;
  second.resume.onclick?.();
  expect(second.prompt.hidden).toBe(true);
  expect(second.remote.current()).toBe(50);
  expect(second.move).toHaveBeenCalledExactlyOnceWith(50);
  second.remote.offer(10);
  expect(second.prompt.hidden).toBe(true);
  second.navigation.seek(60);
  expect(second.move).toHaveBeenLastCalledWith(60);
  second.close();
});

it("dismisses on navigation and ignores detached offers, clicks and movement after retirement", () => {
  const { remote, prompt, resume, stay, navigation, view, move, stop, close } =
    opening();
  remote.offer(80);
  const delayedResume = resume.onclick;
  const delayedStay = stay.onclick;
  navigation.seek(60);
  expect(prompt.hidden).toBe(true);
  expect(move).toHaveBeenCalledExactlyOnceWith(60);
  prompt.isConnected = false;
  remote.offer(10);
  delayedResume?.();
  delayedStay?.();
  view.body.isConnected = false;
  view.callbacks.at(-1)?.();
  close();
  view.body.isConnected = true;
  remote.offer(10);
  navigation.seek(70);
  expect(prompt.hidden).toBe(true);
  expect(remote.current()).toBe(60);
  expect(move).toHaveBeenCalledExactlyOnceWith(60);
  expect(stop).toHaveBeenCalledOnce();
});
