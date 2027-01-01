import { label } from "./reading-controls";
import { selectedPassage } from "./reading-highlight-selection";

type Passage = NonNullable<ReturnType<typeof selectedPassage>>;
const messageDuration = 6000;
const clearance = 8;
const targetHeight = 52;
const inlineClass = "article-highlight-context-inline";
const offscreenClass = "article-highlight-context-offscreen";
type Source = {
  text: string;
  active: () => boolean;
  add: (passage: Passage) => Promise<string>;
};

/** Identify the invocation's exact source coordinates without comparing rendered text.
 * @param first - Passage captured by deliberate activation.
 * @param second - Current valid native range, if present.
 * @returns Whether both ranges identify the same immutable passage.
 */
function same(first: Passage, second: Passage | undefined) {
  return (
    first.start === second?.start &&
    first.end === second.end &&
    first.quote === second.quote
  );
}

/** Preserve a selection through the specific keyboard or pointer activation.
 * @param body - Canonical article text region.
 * @param source - Current verified text and scoped add action.
 * @returns Cleanup for the ephemeral action and its native selection listeners.
 */
export function highlightSelectionAction(body: HTMLElement, source: Source) {
  const panel = label("div", "");
  panel.className = "article-highlight-context";
  const button = label("button", "Highlight selection");
  button.type = "button";
  button.hidden = true;
  const status = label("p", "");
  status.setAttribute("role", "status");
  panel.append(button, status);
  body.after(panel);
  const state = new SelectionActionState(body, source, {
    panel,
    button,
    status,
  });
  const stopWatching = watchSelection(body, button, state);
  state.sync();
  return () => {
    stopWatching();
    state.stop();
    panel.hidden = true;
  };
}

/** Register native interactions limited to one article opening.
 * @param body - Current scrollable article.
 * @param button - Context action just after the article in tab order.
 * @param state - Current opening's selection and activation state.
 * @returns Cleanup for all of these listeners.
 */
function watchSelection(
  body: HTMLElement,
  button: HTMLButtonElement,
  state: SelectionActionState,
) {
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  document.addEventListener("selectionchange", state.sync, options);
  document.addEventListener(
    "focusin",
    (event) => {
      if (event.target !== button && event.target !== body) state.dismiss();
    },
    options,
  );
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event.target !== button) state.dismiss();
    },
    options,
  );
  window.addEventListener("scroll", state.reposition, {
    ...options,
    capture: true,
  });
  window.addEventListener("resize", state.reposition, options);
  body.addEventListener("keydown", state.tab, options);
  button.addEventListener("pointerdown", state.pointer, options);
  button.addEventListener("pointercancel", state.release, options);
  button.addEventListener("focus", state.focus, options);
  button.addEventListener("blur", state.release, options);
  document.addEventListener(
    "pointerup",
    (event) => {
      if (event.target !== button) state.release();
    },
    options,
  );
  button.addEventListener(
    "click",
    () => {
      void state.click();
    },
    options,
  );
  return () => {
    listeners.abort();
  };
}

type Controls = {
  panel: HTMLElement;
  button: HTMLButtonElement;
  status: HTMLElement;
};

/** Keep the floating action inside the visible reading viewport, clear of footer controls.
 * @param body - Original scrollable article region.
 * @param selection - Current valid native selection.
 * @param height - Measured action and announcement space including clearance.
 * @returns A clear slot, a small edge adjustment, an in-flow row, or no visible action.
 */
function contextualTop(
  body: HTMLElement,
  selection: Selection | null,
  height: number,
) {
  const { top, bottom } = body.getBoundingClientRect();
  const start = Math.max(top, 0);
  const end = Math.min(bottom, window.innerHeight);
  if (start >= end) return undefined;
  const first = start + clearance;
  const last = end - height;
  const scrollable = body.scrollHeight > body.clientHeight;
  const floating = first <= last ? last : undefined;
  const fallback = scrollable ? floating : "inline";
  const rect = selection?.getRangeAt(0).getBoundingClientRect();
  if (!rect) return floating ?? fallback;
  if (rect.bottom <= start || rect.top >= end) return undefined;
  const below = rect.bottom + clearance;
  if (below <= last) return below;
  const above = rect.top - height;
  if (above >= first) return above;
  // Reveal an adjacent slot only when the selection stays in view.
  const down = Math.ceil(below - last);
  if (rect.bottom <= end && below + height <= bottom && down < rect.top)
    return { shift: down, scrollable };
  const up = Math.ceil(first - above);
  if (
    rect.top >= start &&
    above >= top + clearance &&
    rect.bottom + up < window.innerHeight
  )
    return { shift: -up, scrollable };
  return fallback;
}

/** Track only the current native selection and one activation in this opening. */
class SelectionActionState {
  private armed: Passage | undefined;
  private pointerHeld = false;
  private focusPending = false;
  private invalidated = false;
  private pending = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private readonly body: HTMLElement;
  private readonly source: Source;
  private readonly controls: Controls;

  constructor(body: HTMLElement, source: Source, controls: Controls) {
    this.body = body;
    this.source = source;
    this.controls = controls;
  }

  private read() {
    return this.source.active()
      ? selectedPassage(this.body, this.source.text, document.getSelection())
      : undefined;
  }

  private collapsed() {
    const selection = document.getSelection();
    return !selection || selection.isCollapsed || !selection.rangeCount;
  }

  private hideMessage = () => {
    clearTimeout(this.timer);
    this.controls.status.textContent = "";
    this.sync();
  };

  private position(selection: Selection | null, reveal = false) {
    const { panel } = this.controls;
    const height = Math.max(
      targetHeight,
      panel.getBoundingClientRect().height + clearance,
    );
    let top = contextualTop(this.body, selection, height);
    if (typeof top === "object" && reveal) {
      window.scrollBy({ top: top.shift, behavior: "instant" });
      top = contextualTop(this.body, selection, height);
    }
    if (typeof top === "object") top = top.scrollable ? undefined : "inline";
    panel.classList.toggle(inlineClass, top === "inline");
    panel.classList.toggle(offscreenClass, top === undefined);
    if (top === "inline") {
      if (reveal && panel.getBoundingClientRect().bottom > window.innerHeight)
        panel.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (top === undefined) {
      return false;
    }
    panel.style.setProperty("--highlight-context-top", `${String(top)}px`);
    return true;
  }

  reposition = () => {
    this.sync();
  };

  sync = (event?: Event) => {
    const { button } = this.controls;
    const offered = this.read();
    const preserved =
      this.armed &&
      this.collapsed() &&
      (this.pointerHeld ||
        this.focusPending ||
        document.activeElement === button);
    if (
      this.armed &&
      ((offered && !same(this.armed, offered)) || (!offered && !preserved))
    ) {
      this.armed = undefined;
      this.invalidated = true;
    }
    button.hidden =
      !this.source.active() || this.pending || !(offered || preserved);
    if (offered && !this.pending)
      button.hidden = !this.position(
        document.getSelection(),
        event?.type === "selectionchange",
      );
    else if (this.controls.status.textContent) this.position(null);
    else if (!preserved) {
      this.controls.panel.classList.toggle(inlineClass, false);
      this.controls.panel.classList.toggle(offscreenClass, false);
    }
  };

  focus = () => {
    this.focusPending = false;
    this.armed = this.read() ?? this.armed;
    if (this.armed) this.invalidated = false;
  };

  release = () => {
    this.pointerHeld = this.focusPending = false;
    this.armed = undefined;
    this.invalidated = false;
    this.sync();
  };

  dismiss = () => {
    this.release();
  };

  tab = (event: KeyboardEvent) => {
    if (event.key !== "Tab" || event.shiftKey) return;
    this.armed = this.read();
    this.focusPending = !!this.armed;
    this.invalidated = false;
    this.sync();
  };

  pointer = (event: PointerEvent) => {
    this.armed = this.read() ?? this.armed;
    this.pointerHeld = !!this.armed;
    this.invalidated = false;
    if (this.armed) event.preventDefault();
  };

  private target() {
    if (this.invalidated) return undefined;
    const current = this.read();
    if (!this.armed) return current;
    if (same(this.armed, current) || (!current && this.collapsed()))
      return this.armed;
    return undefined;
  }

  private report(message: string) {
    this.controls.status.textContent = message;
    this.sync();
    clearTimeout(this.timer);
    this.timer = setTimeout(this.hideMessage, messageDuration);
  }

  click = async () => {
    const { button, status } = this.controls;
    if (!this.source.active() || this.pending || button.hidden) return;
    const passage = this.target();
    if (!passage) {
      this.release();
      return;
    }
    this.pending = true;
    clearTimeout(this.timer);
    const focused = document.activeElement === button;
    button.hidden = true;
    if (focused) this.body.focus({ preventScroll: true });
    document.getSelection()?.removeAllRanges();
    this.armed = undefined;
    this.pointerHeld = this.focusPending = false;
    status.textContent = "Saving highlight…";
    this.sync();
    const message = await this.source
      .add(passage)
      .catch(() => "Could not save highlight. Try again.");
    this.pending = false;
    if (!this.source.active()) return;
    this.report(message);
  };

  stop = () => {
    this.armed = undefined;
    this.pointerHeld = this.focusPending = false;
    this.controls.button.hidden = true;
    this.hideMessage();
  };
}
