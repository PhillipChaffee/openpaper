const preference = "openpaper:browser:reading-pace:1";
const rates = ["100", "200", "300", "400", "500", "600"];
const defaultRate = "300";
const minute = 60_000;

export interface Player {
  count(): number;
  index(): number;
  start(): number;
  word(): string;
  seek(index: number): void;
  advance(): boolean;
  free(): void;
}

interface Options {
  current: () => number;
  seek: (start: number) => void;
  advance?: ((start: number) => void) | undefined;
  open: (anchor: number) => Player;
}

/** Recover a supported device-local pace, even when storage is unavailable.
 * @returns Words per minute as the native select's value.
 */
function savedRate() {
  try {
    const saved = localStorage.getItem(preference);
    if (saved !== null && rates.includes(saved)) return saved;
  } catch {
    // Reading remains available when local storage is blocked.
  }
  return defaultRate;
}

/** Construct a native non-submit action, with its visible accessible name.
 * @param name - Action text.
 * @returns The detached button.
 */
function button(name: string) {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = name;
  return control;
}

/** Provide the literal reading surface and native controls without starting playback.
 * @returns Details and the controls shared by the article binding.
 */
function controls() {
  const panel = document.createElement("details");
  panel.className = "article-pace";
  panel.hidden = true;
  const summary = document.createElement("summary");
  summary.textContent = "Paced reading";
  const fields = document.createElement("section");
  fields.className = "article-pace-fields";
  const word = document.createElement("div");
  word.className = "article-pace-word";
  word.setAttribute("dir", "auto");
  word.tabIndex = 0;
  word.setAttribute("role", "region");
  word.setAttribute("aria-label", "Current word");
  const progress = document.createElement("p");
  progress.className = "article-pace-progress";
  const actions = document.createElement("div");
  actions.className = "article-pace-controls";
  const play = button("Play");
  const previous = button("Previous word");
  const next = button("Next word");
  const restart = button("Restart");
  const pace = document.createElement("label");
  pace.textContent = "Words per minute";
  const rate = document.createElement("select");
  for (const value of rates) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    rate.append(option);
  }
  rate.value = savedRate();
  pace.append(rate);
  actions.append(play, previous, next, restart, pace);
  fields.append(word, progress, actions);
  panel.append(summary, fields);
  const display = { panel, summary, word, progress };
  return { ...display, play, previous, next, restart, rate };
}

type Controls = ReturnType<typeof controls>;

/** Save a supported rate without relying on local storage for playback.
 * @param rate - The pace selection.
 */
function saveRate(rate: HTMLSelectElement) {
  if (!rates.includes(rate.value)) rate.value = defaultRate;
  try {
    localStorage.setItem(preference, rate.value);
  } catch {
    // The selected rate works for this reader even when storage is blocked.
  }
}

class Playback {
  private player: Player | undefined;
  private anchor = 0;
  private synced = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private readonly ui: Controls;
  private readonly options: Options;

  constructor(ui: Controls, options: Options) {
    this.ui = ui;
    this.options = options;
  }

  private show(player: Player) {
    const index = player.index();
    this.ui.word.textContent = player.word();
    this.ui.progress.textContent = `Word ${String(index + 1)} of ${String(player.count())}`;
    this.ui.previous.setAttribute("aria-disabled", String(index === 0));
    this.ui.next.setAttribute(
      "aria-disabled",
      String(index === player.count() - 1),
    );
  }

  private openAt(anchor: number) {
    this.player?.free();
    const player = this.options.open(anchor);
    this.player = player;
    this.anchor = anchor;
    this.synced = player.start();
    this.show(player);
  }

  private align() {
    const anchor = this.options.current();
    if (anchor === this.anchor) return false;
    if (this.ui.panel.open) this.openAt(anchor);
    return true;
  }

  private follow(player: Player, anchor = player.start()) {
    this.anchor = anchor;
    this.synced = player.start();
    this.options.seek(anchor);
  }

  private sync() {
    const player = this.player;
    if (!player || this.align() || player.start() === this.synced) return;
    this.follow(player);
  }

  private clearTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.ui.play.textContent = "Play";
  }

  pause = () => {
    this.clearTimer();
    this.sync();
  };

  close() {
    this.pause();
    this.player?.free();
    this.player = undefined;
    this.ui.word.textContent = "";
    this.ui.progress.textContent = "";
  }

  toggle = () => {
    if (!this.ui.panel.open) {
      this.close();
      return;
    }
    if (this.player) return;
    this.openAt(this.options.current());
  };

  private canPlay() {
    return this.player && this.ui.panel.open && !document.hidden;
  }

  private schedule() {
    this.ui.play.textContent = "Pause";
    this.timer = setTimeout(this.tick, minute / Number(this.ui.rate.value));
  }

  private tick = () => {
    if (!this.canPlay() || this.align() || !this.player?.advance()) {
      this.pause();
      return;
    }
    this.show(this.player);
    if (this.options.advance) {
      this.anchor = this.player.start();
      this.options.advance(this.anchor);
    }
    this.schedule();
  };

  play = () => {
    if (this.timer !== undefined) {
      this.pause();
    } else if (this.canPlay()) {
      this.align();
      this.schedule();
    }
  };

  changeRate = () => {
    saveRate(this.ui.rate);
    if (this.timer === undefined) return;
    this.clearTimer();
    if (this.canPlay()) this.schedule();
    else this.pause();
  };

  private move(delta: number) {
    if (!this.player || !this.ui.panel.open) return;
    if (this.align()) this.clearTimer();
    const player = this.player;
    const index = player.index() + delta;
    if (index < 0 || index >= player.count()) return;
    this.clearTimer();
    player.seek(index);
    this.show(player);
    this.follow(player);
  }

  previous = () => {
    this.move(-1);
  };
  next = () => {
    this.move(1);
  };
  restart = () => {
    const player = this.player;
    if (!player || !this.ui.panel.open) return;
    this.clearTimer();
    player.seek(0);
    this.show(player);
    this.follow(player, 0);
  };

  visibility = () => {
    if (document.hidden) this.pause();
  };
}

/** Observe closing transitions even when native toggle events are coalesced.
 * @param panel - The playback disclosure, whose open attribute tracks each change.
 * @param playback - Controller that must release its cursor on every close.
 * @returns Observer scoped exclusively to this disclosure.
 */
function watchClose(panel: HTMLDetailsElement, playback: Playback) {
  const observer = new MutationObserver((records) => {
    const closed = records.some((record, index) => {
      const next = records[index + 1];
      return (
        record.oldValue !== null &&
        (next ? next.oldValue === null : !panel.open)
      );
    });
    if (!closed) return;
    playback.close();
    if (panel.open) playback.toggle();
  });
  observer.observe(panel, {
    attributes: true,
    attributeFilter: ["open"],
    attributeOldValue: true,
  });
  return observer;
}

/** Bind the hidden panel for a confirmed article with at least one word.
 * @param ui - Native elements that stay mounted throughout the binding.
 * @param options - Local reading cursor and canonical word player factory.
 * @returns Cleanup that releases the word player and all pending playback.
 */
function bind(ui: Controls, options: Options) {
  const playback = new Playback(ui, options);
  const observer = watchClose(ui.panel, playback);
  const folio = ui.panel.closest(".folio-reader") !== null;
  let wasOpen = ui.panel.open;
  let returnToSummary = false;
  ui.panel.hidden = false;
  ui.panel.ontoggle = () => {
    playback.toggle();
    const changed = ui.panel.open !== wasOpen;
    wasOpen = ui.panel.open;
    const available = ui.panel.isConnected && !document.hidden;
    const focused = document.activeElement === ui.summary;
    if (folio && changed && available && focused) {
      if (wasOpen) {
        ui.panel.scrollIntoView({ block: "start", behavior: "instant" });
      } else if (returnToSummary) {
        ui.summary.scrollIntoView({ block: "center", behavior: "instant" });
      }
    }
    returnToSummary = false;
  };
  ui.summary.onclick = () => {
    returnToSummary = ui.panel.open;
    if (folio) ui.summary.focus({ preventScroll: true });
  };
  ui.panel.onkeydown = (event) => {
    if (event.key !== "Escape" || !ui.panel.open || event.isComposing) return;
    event.preventDefault();
    returnToSummary = true;
    ui.panel.open = false;
    playback.close();
    ui.summary.focus({ preventScroll: folio });
  };
  ui.play.onclick = playback.play;
  ui.previous.onclick = playback.previous;
  ui.next.onclick = playback.next;
  ui.restart.onclick = playback.restart;
  ui.rate.onchange = playback.changeRate;
  document.addEventListener("visibilitychange", playback.visibility);
  window.addEventListener("pagehide", playback.pause);
  window.addEventListener("beforeprint", playback.pause);
  playback.toggle();
  return () => {
    observer.disconnect();
    playback.close();
    ui.panel.ontoggle = ui.panel.onkeydown = null;
    ui.summary.onclick = null;
    ui.play.onclick = null;
    ui.previous.onclick = null;
    ui.next.onclick = null;
    ui.restart.onclick = null;
    ui.rate.onchange = null;
    document.removeEventListener("visibilitychange", playback.visibility);
    window.removeEventListener("pagehide", playback.pause);
    window.removeEventListener("beforeprint", playback.pause);
    ui.panel.open = false;
    ui.panel.hidden = true;
  };
}

/** Offer optional one-word-at-a-time reading from the article's usual reading anchor.
 * @returns A hidden details panel and binder for a non-empty local word stream.
 */
export function pacedReading() {
  const ui = controls();
  return { panel: ui.panel, bind: (options: Options) => bind(ui, options) };
}
