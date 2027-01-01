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
 * @returns The mounted controls and lifetime signals.
 */
export function noteFixture(access: NoteAccess | null) {
  const controls = new Map<string, Control>();
  const view = Object.assign(new EventTarget(), {
    navigation: new EventTarget(),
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
  return { ui, doc, view, cleanup };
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
