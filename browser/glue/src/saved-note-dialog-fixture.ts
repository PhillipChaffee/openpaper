import { vi } from "vitest";
import type { NoteAccess, NoteReply } from "./saved-note-dialog";
import { mountPassageNote } from "./saved-note-dialog";

class Control extends EventTarget {
  hidden = false;
  disabled = false;
  readOnly = false;
  open = false;
  value = "";
  textContent = "";
  focus = vi.fn();
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  click() {
    if (!this.hidden && !this.disabled) this.dispatchEvent(new Event("click"));
  }
}

/** Simulate note operations independently of extension storage and navigation.
 * @param access - Synthetic storage results.
 * @param hasNavigation - Whether the synthetic browser supports Navigation API events.
 * @returns The mounted controls and lifetime signals.
 */
export function noteFixture(access: NoteAccess | null, hasNavigation = true) {
  const controls = new Map<string, Control>();
  const frames = new Map<number, () => void>();
  let sequence = 0;
  const navigation = new EventTarget();
  const view = Object.assign(new EventTarget(), {
    ...(hasNavigation && { navigation }),
    requestAnimationFrame(callback: () => void) {
      frames.set(++sequence, callback);
      return sequence;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
    },
  });
  const doc = {
    URL: "https://example.invalid/saved-page.html#one",
    defaultView: view,
    getElementById(id: string) {
      let element = controls.get(id);
      if (!element) {
        element = new Control();
        controls.set(id, element);
      }
      return element;
    },
  };
  const cleanup = mountPassageNote(doc as unknown as Document, access);
  const ui = (name: string) => doc.getElementById("saved-note" + name);
  const paint = () => {
    for (const [id, frame] of [...frames]) {
      frames.delete(id);
      frame();
    }
  };
  return { ui, doc, view, navigation, frames, paint, cleanup };
}

/** Hold a storage result until after another UI or navigation event.
 * @returns The pending result and its release operation.
 */
export function pendingNote() {
  let resolve!: (r: NoteReply) => void;
  const result = new Promise<NoteReply>((r) => {
    resolve = r;
  });
  return { result, resolve };
}
