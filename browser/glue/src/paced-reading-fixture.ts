import { vi } from "vitest";
import { pacedReading, type Player } from "./paced-reading";
import { observers } from "./reading-position-fixture";

const words = ["First", "<literal>", "مرحبا", "Last"];
const literalStart = 6;
const arabicStart = 16;
const lastStart = 22;
const insideLiteral = 7;
const starts = [0, literalStart, arabicStart, lastStart];

export class Control {
  children: Control[] = [];
  value = "";
  textContent = "";
  className = "";
  type = "";
  hidden = false;
  open = false;
  isConnected = true;
  focus = vi.fn();
  scrollIntoView = vi.fn();
  closest = vi.fn((): Control | null => this);
  onclick: (() => void) | null = null;
  onchange: (() => void) | null = null;
  ontoggle: (() => void) | null = null;
  onkeydown: ((event: KeyboardEvent) => void) | null = null;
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
  activeElement: Control | null = null;
  createElement(tag: string) {
    const control = new Control(tag);
    control.focus.mockImplementation(() => {
      this.activeElement = control;
    });
    return control;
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
export function setup(saved: string | null = null) {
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
  const [summary] = panel.find("summary");
  const [play, previous, next, restart] = panel.find("button");
  const rate = panel.find("select")[0];
  const fields = panel.find("section")[0];
  if (!summary || !play || !previous || !next || !restart || !rate || !fields)
    throw Error("Missing speed reading controls");
  const [word] = fields.find("div");
  const [progress] = fields.find("p");
  if (!word || !progress) throw Error("Missing speed reading display");
  const current = vi.fn(() => insideLiteral);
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
    summary,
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
