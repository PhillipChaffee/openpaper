import { afterEach, expect, it, vi } from "vitest";
import { pacedReading, type Player } from "./paced-reading";
import { observers } from "./reading-position-fixture";

const key = "openpaper:browser:reading-pace:1";
const words = ["First", "<literal>", "مرحبا", "Last"];
const starts = [0, 6, 16, 22];

class Control {
  children: Control[] = [];
  value = "";
  textContent = "";
  className = "";
  type = "";
  hidden = false;
  open = false;
  onclick: (() => void) | null = null;
  onchange: (() => void) | null = null;
  ontoggle: (() => void) | null = null;
  attributes = new Map<string, string>();
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  append(...children: Control[]) {
    this.children.push(...children);
  }
  constructor(public tag: string) {}
  find(tag: string): Control[] {
    return [
      ...(this.tag === tag ? [this] : []),
      ...this.children.flatMap((child) => child.find(tag)),
    ];
  }
}

class Events extends EventTarget {
  hidden = false;
  createElement(tag: string) {
    return new Control(tag);
  }
}

/** Inject the canonical stream API while preserving movement and release semantics.
 * @param anchor - Stored character offset, including an offset inside a word.
 * @returns The instrumented local player.
 */
function createPlayer(anchor: number) {
  let index = starts.filter((start) => start <= anchor).length - 1;
  return {
    count: () => words.length,
    index: () => index,
    start: () => starts[index] ?? 0,
    word: () => words[index] ?? "",
    seek: vi.fn((next: number) => {
      index = next;
    }),
    advance: vi.fn(() => {
      if (index === words.length - 1) return false;
      index += 1;
      return true;
    }),
    free: vi.fn(),
  } satisfies Player;
}

/** Supply the real panel with a DOM, lifecycle events, and local player factory.
 * @param saved - Existing device's preference, if available.
 * @returns User-facing controls and observable effects.
 */
function setup(saved: string | null = null) {
  vi.useFakeTimers();
  const doc = new Events();
  const win = new Events();
  const read = vi.fn(() => saved);
  const write = vi.fn();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("localStorage", { getItem: read, setItem: write });
  observers();
  const pace = pacedReading();
  const panel = pace.panel as unknown as Control;
  const [play, previous, next, restart] = panel.find("button");
  const rate = panel.find("select")[0];
  const fields = panel.find("section")[0];
  if (!play || !previous || !next || !restart || !rate || !fields)
    throw Error("Missing speed reading controls");
  const [word] = fields.find("div");
  const [progress] = fields.find("p");
  if (!word || !progress) throw Error("Missing speed reading display");
  const current = vi.fn(() => 7);
  const seek = vi.fn((anchor: number) => {
    current.mockReturnValue(anchor);
  });
  const players: ReturnType<typeof createPlayer>[] = [];
  const open = vi.fn((anchor: number) => {
    const player = createPlayer(anchor);
    players.push(player);
    return player;
  });
  const options = { current, seek, open };
  const expand = (expanded: boolean) => {
    panel.open = expanded;
    panel.ontoggle?.();
  };
  return {
    pace,
    panel,
    play,
    previous,
    next,
    restart,
    rate,
    word,
    progress,
    doc,
    win,
    read,
    write,
    current,
    seek,
    open,
    players,
    options,
    expand,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("opens lazily at the current canonical word and does not jump on a stationary close", () => {
  const f = setup();
  expect(f.panel.hidden).toBe(true);
  expect(f.panel.className).toBe("article-pace");
  expect(f.panel.find("summary")[0]?.textContent).toBe("Paced reading");
  expect(f.panel.find("button").map((button) => button.type)).toEqual([
    "button",
    "button",
    "button",
    "button",
  ]);
  const unbind = f.pace.bind(f.options);
  expect(f.panel.hidden).toBe(false);
  expect(f.open).not.toHaveBeenCalled();
  f.previous.onclick?.();
  f.next.onclick?.();
  f.restart.onclick?.();
  expect(f.open).not.toHaveBeenCalled();
  f.expand(true);
  expect(f.open).toHaveBeenCalledWith(7);
  expect(f.word.textContent).toBe("<literal>");
  expect(f.word.attributes.get("dir")).toBe("auto");
  expect(f.progress.textContent).toBe("Word 2 of 4");
  expect(f.play.textContent).toBe("Play");
  f.expand(true);
  vi.advanceTimersByTime(1000);
  expect(f.open).toHaveBeenCalledTimes(1);
  expect(f.word.textContent).toBe("<literal>");
  f.expand(false);
  expect(f.seek).not.toHaveBeenCalled();
  expect(f.players[0]?.free).toHaveBeenCalledOnce();
  expect(f.word.textContent).toBe("");
  f.current.mockReturnValue(16);
  f.expand(true);
  expect(f.open).toHaveBeenLastCalledWith(16);
  expect(f.word.textContent).toBe("مرحبا");
  unbind();
  expect(f.players[1]?.free).toHaveBeenCalledOnce();
  expect(f.panel.hidden).toBe(true);
  expect(f.panel.open).toBe(false);
  expect(f.play.onclick).toBeNull();
  expect(f.panel.ontoggle).toBeNull();
});

it("uses the selected interval, holds the final word for a full interval, and syncs at the end", () => {
  const f = setup("600");
  f.current.mockReturnValue(0);
  f.pace.bind(f.options);
  f.expand(true);
  f.play.onclick?.();
  expect(f.play.textContent).toBe("Pause");
  vi.advanceTimersByTime(99);
  expect(f.word.textContent).toBe("First");
  vi.advanceTimersByTime(1);
  expect(f.word.textContent).toBe("<literal>");
  vi.advanceTimersByTime(200);
  expect(f.word.textContent).toBe("Last");
  expect(f.play.textContent).toBe("Pause");
  expect(f.seek).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(f.play.textContent).toBe("Play");
  expect(f.seek).toHaveBeenCalledExactlyOnceWith(22);
  expect(f.progress.textContent).toBe("Word 4 of 4");
  expect(f.next.attributes.get("aria-disabled")).toBe("true");
  f.next.onclick?.();
  expect(f.seek).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("synchronizes paused playback, word steps and restart without replacing controls", () => {
  const f = setup();
  f.pace.bind(f.options);
  f.expand(true);
  f.play.onclick?.();
  vi.advanceTimersByTime(200);
  f.play.onclick?.();
  expect(f.seek).toHaveBeenLastCalledWith(16);
  expect(f.play.textContent).toBe("Play");
  f.previous.onclick?.();
  expect(f.word.textContent).toBe("<literal>");
  expect(f.seek).toHaveBeenLastCalledWith(6);
  f.play.onclick?.();
  f.next.onclick?.();
  expect(f.seek).toHaveBeenLastCalledWith(16);
  expect(vi.getTimerCount()).toBe(0);
  f.restart.onclick?.();
  expect(f.word.textContent).toBe("First");
  expect(f.seek).toHaveBeenLastCalledWith(0);
  expect(f.previous.attributes.get("aria-disabled")).toBe("true");
  f.previous.onclick?.();
  expect(f.seek).toHaveBeenCalledTimes(4);
  expect(f.panel.find("button")[0]).toBe(f.play);
});

it.each(["visibilitychange", "pagehide", "beforeprint", "close", "unbind"])(
  "pauses and returns to the same article word on %s",
  (event) => {
    const f = setup();
    const unbind = f.pace.bind(f.options);
    f.expand(true);
    f.play.onclick?.();
    vi.advanceTimersByTime(200);
    if (event === "visibilitychange") {
      f.doc.hidden = true;
      f.doc.dispatchEvent(new Event(event));
    } else if (event === "close") f.expand(false);
    else if (event === "unbind") unbind();
    else f.win.dispatchEvent(new Event(event));
    expect(f.seek).toHaveBeenCalledExactlyOnceWith(16);
    expect(f.play.textContent).toBe("Play");
    expect(vi.getTimerCount()).toBe(0);
    f.doc.hidden = false;
    f.doc.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(1000);
    expect(f.seek).toHaveBeenCalledTimes(1);
  },
);

it("persists a validated rate and replaces a running interval immediately", () => {
  const f = setup("250");
  expect(f.rate.value).toBe("300");
  f.pace.bind(f.options);
  f.expand(true);
  f.play.onclick?.();
  f.rate.value = "600";
  f.rate.onchange?.();
  expect(f.write).toHaveBeenCalledWith(key, "600");
  vi.advanceTimersByTime(100);
  expect(f.word.textContent).toBe("مرحبا");
  f.rate.value = "invalid";
  f.rate.onchange?.();
  expect(f.rate.value).toBe("300");
  expect(f.write).toHaveBeenLastCalledWith(key, "300");
  vi.advanceTimersByTime(199);
  expect(f.word.textContent).toBe("مرحبا");
  vi.advanceTimersByTime(1);
  expect(f.word.textContent).toBe("Last");
});

it("uses the default when storage access fails and accepts session changes", () => {
  const f = setup();
  const blocked = () => {
    throw Error("Storage blocked");
  };
  f.read.mockImplementation(blocked);
  f.write.mockImplementation(blocked);
  const pace = pacedReading();
  const panel = pace.panel as unknown as Control;
  const rate = panel.find("select")[0];
  if (!rate) throw Error("Missing speed selection");
  expect(rate.value).toBe("300");
  pace.bind(f.options);
  rate.value = "100";
  rate.onchange?.();
  expect(rate.value).toBe("100");
});

it("does not start when hidden and stops at a close before its toggle event", () => {
  const f = setup();
  f.pace.bind(f.options);
  f.expand(true);
  f.doc.hidden = true;
  f.play.onclick?.();
  expect(vi.getTimerCount()).toBe(0);
  f.doc.hidden = false;
  f.play.onclick?.();
  f.panel.open = false;
  f.previous.onclick?.();
  vi.advanceTimersByTime(200);
  expect(f.word.textContent).toBe("<literal>");
  expect(f.play.textContent).toBe("Play");
  expect(f.seek).not.toHaveBeenCalled();
  f.panel.ontoggle?.();
  expect(f.players[0]?.free).toHaveBeenCalledOnce();
});

it("pauses when a running pace changes after the document is hidden", () => {
  const f = setup();
  f.pace.bind(f.options);
  f.expand(true);
  f.play.onclick?.();
  vi.advanceTimersByTime(200);
  f.doc.hidden = true;
  f.rate.value = "500";
  f.rate.onchange?.();
  expect(f.seek).toHaveBeenCalledExactlyOnceWith(16);
  expect(vi.getTimerCount()).toBe(0);
  expect(f.play.textContent).toBe("Play");
});
