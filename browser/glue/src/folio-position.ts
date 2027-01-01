import { move_visible_order } from "../../../target/browser-store/openpaper_browser";
import { command } from "./folio-selection-actions";
import { label } from "./reading-controls";
import { option } from "./folder-filter";

export type PositionState = Readonly<{
  expected: readonly string[];
  shown: readonly { id: string; title: string }[];
  source: string;
  ready: boolean;
}>;
type Send = (choice: { items: string[]; expected: string[] }) => Promise<void>;
const minimum = 2;
const snapshotLimit = 256;
const idLength = 41;
const itemId =
  /^item:(?!00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const changed = "The selection changed. Check the position again.";

/** Bound copies and serialization before any data crosses into Wasm.
 * @param state - Confirmed complete order and its displayed article rows.
 * @returns Detached ordered IDs, display labels and a selection identity.
 */
function snapshot(state: PositionState) {
  const bounded = (count: number) => count >= minimum && count <= snapshotLimit;
  const canonical = (id: string) => id.length === idLength && itemId.test(id);
  if (
    !bounded(state.expected.length) ||
    !bounded(state.shown.length) ||
    !state.expected.every(canonical) ||
    !state.shown.every((row) => canonical(row.id))
  )
    return;
  const visible = state.shown.map((row) => row.id);
  const current = visible.indexOf(state.source);
  if (current < 0) return;
  const expected = [...state.expected];
  const titles = state.shown.map(
    (row) => row.title.trim() || "Untitled article",
  );
  return {
    expected,
    visible,
    source: state.source,
    current,
    titles,
    key: JSON.stringify([expected, visible, state.source]),
  };
}

type Draft = NonNullable<ReturnType<typeof snapshot>>;

/** Convert a checked click into a Rust proposal for the entire confirmed list.
 * @param draft - Detached snapshot matching the controls.
 * @param target - Visible index of the chosen slot.
 * @returns Proposed complete order and independently captured original order.
 */
function proposal(draft: Draft, target: number) {
  const { expected, visible, source } = draft;
  const raw = JSON.stringify([expected, visible, source, visible[target]]);
  // All entries are fixed-width canonical ASCII. String length equals UTF-8 bytes.
  const metadataLimit = 4096;
  const bytesPerEntry = 44;
  if (
    raw.length >
    metadataLimit + bytesPerEntry * (expected.length + visible.length)
  )
    throw Error(changed);
  const items = JSON.parse(move_visible_order(raw)) as string[];
  return { items, expected: [...expected] };
}

/** Create native controls within the selection toolbar.
 * @returns Stable nodes and a short explanation that can hold focus during verification.
 */
function controls() {
  const element = document.createElement("div");
  element.className = "folio-position";
  element.hidden = true;
  const group = document.createElement("div");
  group.className = "article-order";
  const select = document.createElement("select");
  select.setAttribute("aria-label", "Position in this list");
  const move = command("Move here");
  const help = label("span", "Only shown articles change positions.");
  help.tabIndex = -1;
  const status = label("span", "");
  status.setAttribute("role", "status");
  group.append(select, move);
  element.append(group, help, status);
  return { element, select, move, help, status };
}

class PositionPicker {
  readonly ui = controls();
  private draft: Draft | undefined;
  private ready = false;
  private busy = false;
  private selection = 0;
  private restore: HTMLElement | undefined;

  private readonly send: Send;

  constructor(send: Send) {
    this.send = send;
  }

  private availability(target: number, valid: boolean) {
    const { select, move, help } = this.ui;
    const enabled = !!this.draft && this.ready && !this.busy;
    const focused = [select, move].find(
      (node) => document.activeElement === node,
    );
    if (!enabled && focused) {
      this.restore = focused;
      help.focus({ preventScroll: true });
    }
    select.disabled = !enabled;
    move.disabled =
      !enabled ||
      !valid ||
      !this.draft?.visible[target] ||
      target === this.draft.current;
    if (
      enabled &&
      this.restore &&
      document.activeElement === help &&
      !(this.restore === move && move.disabled)
    ) {
      this.restore.focus({ preventScroll: true });
    }
    if (enabled) this.restore = undefined;
  }

  private bind() {
    const { select, move, status } = this.ui;
    const active = this.draft;
    const lifetime = this.selection;
    const value = select.value;
    const target = Number(value);
    this.availability(
      target,
      String(target) === value && Number.isInteger(target),
    );
    const click = async () => {
      if (
        move.onclick !== click ||
        !active ||
        move.disabled ||
        !move.isConnected ||
        value !== select.value
      )
        return;
      this.busy = true;
      this.bind();
      try {
        await this.send(proposal(active, target));
      } catch {
        if (lifetime === this.selection) {
          status.textContent = changed;
          this.ready = false;
        }
      } finally {
        this.busy = false;
        if (lifetime === this.selection) select.value = String(active.current);
        this.bind();
      }
    };
    move.onclick = click;
    select.onchange = () => {
      if (move.onclick !== click) return;
      status.textContent = "";
      this.bind();
    };
  }

  paint = (state: PositionState | undefined) => {
    const { element, select, status } = this.ui;
    const next = state && snapshot(state);
    const different = next?.key !== this.draft?.key;
    if (different) {
      this.selection++;
      this.restore = undefined;
      status.textContent =
        next && this.draft && select.value !== String(this.draft.current)
          ? changed
          : "";
    }
    if (
      next &&
      (different ||
        next.titles.some((title, i) => title !== this.draft?.titles[i]))
    ) {
      const chosen = different ? String(next.current) : select.value;
      select.replaceChildren(
        ...next.titles.map((title, i) =>
          option(String(i), String(i + 1) + " · " + title),
        ),
      );
      select.value = chosen;
    }
    this.draft = next;
    this.ready = state?.ready === true;
    element.hidden = !this.draft;
    this.bind();
  };
}

/** Build a position picker for one verified visible selection.
 * @param send - Revalidate, submit and present the result for the selected library.
 * @returns Detached controls and an updater. Pass undefined when the selection ends.
 */
export function folioPosition(send: Send) {
  const picker = new PositionPicker(send);
  return { element: picker.ui.element, paint: picker.paint };
}
