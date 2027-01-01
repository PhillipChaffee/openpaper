type Control = HTMLButtonElement | HTMLTextAreaElement;
type Target = { id: string; role: string; control: Control };
type Snapshot = Target & {
  selection?: {
    start: number;
    end: number;
    direction: "forward" | "backward" | "none";
    scroll: number;
  };
};
const inputRole = "editor-input";

/** Reveal only the new destination of a deliberate editor action.
 * @param target - Editor, original action or surviving disclosure.
 */
export function reveal(target: HTMLElement | undefined) {
  if (!target) return;
  target.focus({ preventScroll: true });
  if (document.activeElement === target)
    target.scrollIntoView({ block: "nearest" });
}

/** Remember the current control by its stable annotation identity across a checked list update. */
export class HighlightFocus {
  private readonly targets: Target[] = [];

  track(id: string, role: string, control: Control) {
    this.targets.push({ id, role, control });
  }

  private current() {
    return this.targets.find(
      ({ control }) => control === document.activeElement,
    );
  }

  remember(): Snapshot | undefined {
    const target = this.current();
    if (target?.role !== inputRole) return target;
    const input = target.control as HTMLTextAreaElement;
    return {
      ...target,
      selection: {
        start: input.selectionStart,
        end: input.selectionEnd,
        direction: input.selectionDirection,
        scroll: input.scrollTop,
      },
    };
  }

  restore(snapshot: Snapshot | undefined) {
    if (!snapshot) return;
    const exact = this.targets.find(
      ({ id, role }) => id === snapshot.id && role === snapshot.role,
    );
    const target =
      exact?.control.disabled && snapshot.role.startsWith("editor-")
        ? this.targets.find(
            ({ id, role, control }) =>
              id === snapshot.id &&
              !control.disabled &&
              (role === inputRole || role === "editor-cancel"),
          )
        : exact;
    if (target && !target.control.disabled) {
      target.control.focus({ preventScroll: true });
      if (snapshot.selection) {
        const input = target.control as HTMLTextAreaElement;
        const { start, end, direction, scroll } = snapshot.selection;
        input.setSelectionRange(start, end, direction);
        input.scrollTop = scroll;
      }
    }
  }

  clear() {
    this.targets.length = 0;
  }

  claimEditor(id: string) {
    const target = this.current();
    if (target?.id !== id || !target.role.startsWith("editor-"))
      return undefined;
    const controller = new AbortController();
    let released = false;
    const release = () => {
      released = true;
      controller.abort();
    };
    const options = { signal: controller.signal };
    document.addEventListener("pointerdown", release, options);
    document.addEventListener(
      "focusin",
      (event) => {
        if (event.target !== target.control) release();
      },
      options,
    );
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Tab") release();
      },
      options,
    );
    return {
      owns: () => !released && document.activeElement === target.control,
      release,
    };
  }
}
