import { vi } from "vitest";

class SettingsNode {
  children: SettingsNode[] = [];
  hidden = false;
  open = false;
  textContent = "";
  id = "";
  constructor(readonly tag: string) {}
  append(...nodes: SettingsNode[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: SettingsNode[]) {
    this.children = nodes;
  }
  values() {
    return this.children
      .find((node) => node.tag === "dl")
      ?.children.filter((node) => node.tag === "dd")
      .map((node) => node.textContent);
  }
}

/** Model a native selector, its wrapping label and adjacent disclosure.
 * @returns Recorded options and mounted detail tree.
 */
export function settingsPicker() {
  const added = new Map<string, string>();
  const following: SettingsNode[] = [];
  const picker = {
    value: "",
    disabled: true,
    isConnected: true,
    onchange: async () => {},
    focus: vi.fn(),
    ownerDocument: { createElement: (tag: string) => new SettingsNode(tag) },
    parentElement: { after: (node: SettingsNode) => following.push(node) },
    add(option: { text: string; value: string }) {
      added.set(option.value, option.text);
    },
  };
  const details = () => {
    const node = following[0];
    if (!node) throw Error("Missing adjoining library disclosure");
    return node;
  };
  return { picker, added, details };
}
