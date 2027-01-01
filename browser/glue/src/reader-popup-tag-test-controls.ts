/** Small DOM fixture carrying the native checkbox, label and list relationships. */
class Node {
  readonly children: Node[] = [];
  readonly ownerDocument = { createElement: () => new Node() };
  textContent = "";
  type = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  open = false;
  isConnected = true;
  onchange = () => {};
  onfocus = () => {};
  pseudoClass = "";
  matches = (selector: string) => this.pseudoClass === selector;
  scrollTop = 0;
  bounds = { top: 0, bottom: 0, height: 0 };
  getBoundingClientRect() {
    return this.bounds;
  }

  focus = () => {};
  append(...nodes: Node[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Node[]) {
    this.children.splice(0, this.children.length, ...nodes);
  }
}

/** Build the additional controls present alongside folder filing.
 * @param button - Fresh action button carrying a click handler.
 * @returns Tag controls and their selector bindings.
 */
export function tagControls<T>(button: () => T) {
  const choose = button(),
    next = button(),
    previous = button(),
    save = button(),
    cancel = button();
  const picker = new Node(),
    list = new Node(),
    count = new Node(),
    pending = new Node(),
    names = new Node();
  const elements: [string, unknown][] = [
    ["#reader-choose-tags", choose],
    ["#reader-tag-picker", picker],
    ["#reader-tags", list],
    ["#reader-tag-count", count],
    ["#reader-tag-next", next],
    ["#reader-tag-previous", previous],
    ["#reader-tag-save", save],
    ["#reader-tag-cancel", cancel],
    ["#reader-pending-tags", pending],
    ["#reader-pending-tag-names", names],
  ];
  const row = (i = 0) => {
    const label = list.children[i];
    const input = label?.children[0],
      title = label?.children[1];
    if (!input || !title) throw Error("Missing checkbox row");
    return { label, input, title };
  };
  const toggle = (i = 0) => {
    const { input } = row(i);
    input.checked = !input.checked;
    input.onchange();
  };
  return {
    choose,
    next,
    previous,
    save,
    cancel,
    picker,
    list,
    count,
    pending,
    names,
    row,
    toggle,
    elements,
  };
}
