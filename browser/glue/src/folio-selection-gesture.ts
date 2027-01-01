const holdTime = 550;
const slop = 10;

/** Keep the native story button available to touch, pointer and keyboard users.
 * @param button - Stable story opener for this row.
 * @param interactions - Selection handlers scoped to the current library.
 * @param interactions.hold - Try to enter selection from a touch long press.
 * @param interactions.selecting - Whether a click currently toggles selection.
 * @param interactions.toggle - Toggle this row or a range from the last anchor.
 */
export function storyGesture(
  button: HTMLButtonElement,
  interactions: {
    hold: () => boolean;
    selecting: () => boolean;
    toggle: (shift: boolean) => void;
  },
) {
  const open = button.onclick;
  let held = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
  };
  button.onpointerdown = (event) => {
    cancel();
    held = false;
    if (event.pointerType !== "touch" || interactions.selecting()) return;
    const { clientX, clientY } = event;
    button.onpointermove = (next) => {
      if (Math.hypot(clientX - next.clientX, clientY - next.clientY) > slop)
        cancel();
    };
    timer = setTimeout(() => {
      held = interactions.hold();
    }, holdTime);
  };
  button.onpointerup = button.onpointercancel = button.onpointerleave = cancel;
  button.oncontextmenu = (event) => {
    if (event.pointerType === "touch") event.preventDefault();
  };
  button.onkeydown = (event) => {
    if (
      interactions.selecting() &&
      event.shiftKey &&
      (event.key === " " || event.key === "Enter")
    ) {
      event.preventDefault();
      if (!event.repeat) interactions.toggle(true);
    }
  };
  button.onclick = (event) => {
    if (held && event.detail !== 0) {
      held = false;
      return;
    }
    if (interactions.selecting()) {
      interactions.toggle(event.shiftKey);
      return;
    }
    return open?.call(button, event) as unknown;
  };
}

/** Retire the active presentation on navigation and restore focus on cancellation.
 * @param source - Retained view and ordering control.
 * @param source.list - List hidden during a reading session.
 * @param source.connection - Recheck order controls without leaving the current shelf.
 * @param source.panel - Persistent owner of the selected replica.
 * @param source.library - Native order picker.
 * @param source.library.order - Stable select element.
 * @param cancel - End selection and optionally return to its original focus.
 * @param leave - Invalidate pending controls on a view change.
 */
export function selectionNavigation(
  source: {
    list: HTMLElement;
    panel: HTMLElement;
    connection: () => void;
    library: { order: HTMLSelectElement };
  },
  cancel: (focus: boolean) => void,
  leave: () => void,
) {
  const { list, panel } = source;
  list.onkeydown = (event) => {
    if (event.key === "Escape" && !event.defaultPrevented) cancel(true);
  };
  const { order } = source.library;
  const reorder = order.onchange;
  order.onchange = (event) => {
    leave();
    reorder?.call(order, event);
  };
  let attached = true;
  window.addEventListener("hashchange", leave);
  window.addEventListener("offline", source.connection);
  window.addEventListener("online", source.connection);
  const observer = new MutationObserver(() => {
    if (attached && !list.isConnected) leave();
    attached = list.isConnected;
    if (panel.isConnected) return;
    observer.disconnect();
    window.removeEventListener("hashchange", leave);
    window.removeEventListener("offline", source.connection);
    window.removeEventListener("online", source.connection);
  });
  observer.observe(document.body, { subtree: true, childList: true });
}
