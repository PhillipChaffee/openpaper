import { afterEach, expect, it, vi } from "vitest";
import {
  articleAnnotationControls,
  type AnnotationView,
} from "./article-annotation-controls";

class Element extends EventTarget {
  children: Element[] = [];
  parent: Element | undefined;
  textContent = "";
  className = "";
  dir = "";
  open = false;
  disabled = false;
  hidden = false;
  type = "";
  attributes = new Map<string, string>();
  constructor(readonly tag: string) {
    super();
  }
  get isConnected(): boolean {
    return this.tag === "root" || !!this.parent?.isConnected;
  }
  get text(): string {
    return (
      this.textContent + this.children.map((child) => child.text).join(" ")
    );
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
    if (key === "dir") this.dir = value;
  }
  append(...nodes: Element[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Element[]) {
    for (const node of this.children) node.parent = undefined;
    this.children = [];
    this.append(...nodes);
  }
  contains(node: Element): boolean {
    return this === node || this.children.some((child) => child.contains(node));
  }
  closest(selector: string): Element | null {
    if (
      selector === "details:not([open])" &&
      this.tag === "details" &&
      !this.open
    )
      return this;
    return this.parent?.closest(selector) ?? null;
  }
  focus() {
    Object.assign(document, { activeElement: this });
  }
  click() {
    this.dispatchEvent(new Event("click"));
  }
  all(tag: string): Element[] {
    return [
      ...(this.tag === tag ? [this] : []),
      ...this.children.flatMap((child) => child.all(tag)),
    ];
  }
  button(label: string): Element {
    const button = this.all("button").find(
      (entry) => entry.textContent === label,
    );
    if (!button) throw Error("Missing " + label);
    return button;
  }
}
const initial: AnnotationView = { mode: "off", status: "idle", conflicts: [] };
const enable = "Enable note sync";
const resume = "Resume note sync";
const pause = "Pause note sync";
const sync = "Sync now";
const keepLocal = "Keep this browser’s version";
const keepRemote = "Keep the server’s version";
const conflict = {
  key: "opaque/private/token",
  quote: "A <script>say()</script> باب",
  local: "<img src=x> שלום".repeat(300),
  remote: null,
};
/** Assemble a browser-shaped DOM event and focus fixture.
 * @returns Native disclosure controls with isolated callbacks.
 */
function setup() {
  const root = new Element("root");
  const document = {
    createElement: (tag: string) => new Element(tag),
    activeElement: root,
  };
  vi.stubGlobal("document", document);
  const active = vi.fn(() => true);
  const dispatch = vi.fn();
  const view = articleAnnotationControls(active, dispatch);
  const panel = view.panel as unknown as Element;
  root.append(panel);
  view.render(initial);
  return {
    ...view,
    root,
    document,
    panel,
    dispatch,
    active,
    set: (state: Partial<AnnotationView>) => {
      view.render({ ...initial, ...state });
    },
  };
}
afterEach(() => vi.unstubAllGlobals());

it("shows scoped consent before explicit activation and does not enroll on disclosure", () => {
  const f = setup();
  expect(f.panel.open).toBe(false);
  expect(f.panel.all("summary")[0]?.textContent).toBe("Note sync · Off");
  expect(f.panel.text).toMatch(
    /existing and future saved highlights, notes and removals.*this article.*this library’s server/i,
  );
  expect(f.panel.text).toMatch(/drafts stay local/i);
  expect(f.panel.text).toMatch(/each browser.*separately/i);
  f.panel.button(enable).click();
  f.panel.open = true;
  expect(f.dispatch).not.toHaveBeenCalled();
  f.panel.button(enable).click();
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ op: "enable" });
});
it("updates state without opening the disclosure or losing safe keyboard focus", () => {
  const f = setup();
  f.set({ mode: "on", status: "pending" });
  expect(f.panel.open).toBe(false);
  f.panel.open = true;
  f.panel.button(pause).focus();
  f.set({ mode: "on", status: "synced" });
  expect(f.panel.open).toBe(true);
  expect(f.document.activeElement).toBe(f.panel.button(pause));
  f.root.focus();
  f.set({ mode: "on", status: "offline" });
  expect(f.document.activeElement).toBe(f.root);
  f.panel.button(pause).click();
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ op: "pause" });
  f.set({ mode: "paused" });
  expect(f.panel.all("summary")[0]?.textContent).toBe("Note sync · Paused");
  expect(f.panel.text).toMatch(/copies.*both places/i);
  expect(f.panel.text).toMatch(/changes.*while paused.*removals.*resume/i);
  f.panel.button(resume).click();
  expect(f.dispatch).toHaveBeenLastCalledWith({ op: "enable" });
});
it.each(["working", "offline", "unavailable", "full", "sign-in"] as const)(
  "allows pause even when %s and prevents disabled sync",
  (status) => {
    const f = setup();
    f.set({ mode: "on", status });
    f.panel.open = true;
    expect(f.panel.button(sync).disabled).toBe(true);
    f.panel.button(sync).click();
    expect(f.dispatch).not.toHaveBeenCalled();
    f.panel.button(pause).click();
    expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ op: "pause" });
  },
);
it.each(["idle", "pending", "synced", "retry", "stale"] as const)(
  "offers explicit sync when %s",
  (status) => {
    const f = setup();
    f.panel.open = true;
    f.set({ mode: "on", status });
    f.panel.button(sync).click();
    expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ op: "sync" });
  },
);
it("uses literal, selectable versions and version-bound choices", () => {
  const f = setup();
  f.panel.open = true;
  f.set({
    mode: "on",
    conflicts: [
      conflict,
      { ...conflict, key: "next", quote: "Another passage" },
    ],
  });
  expect(f.panel.all("summary")[0]?.textContent).toBe(
    "Note sync · Review changes",
  );
  expect(f.panel.text).toContain(conflict.local);
  expect(f.panel.text).toContain(conflict.quote);
  expect(f.panel.text).not.toContain("Another passage");
  expect(f.panel.text).not.toContain(conflict.key);
  expect(f.panel.all("blockquote")[0]?.dir).toBe("auto");
  expect(
    f.panel.all("p").find((node) => node.textContent === conflict.local)?.dir,
  ).toBe("auto");
  expect(f.panel.all("p").map((node) => node.textContent)).toContain("Removed");
  expect(f.panel.text).toMatch(/replaces the other version/i);
  const old = f.panel.button(keepLocal);
  old.focus();
  f.set({ mode: "on", conflicts: [conflict], status: "pending" });
  expect(f.document.activeElement).toBe(f.panel.button(keepLocal));
  old.click();
  expect(f.dispatch).not.toHaveBeenCalled();
  f.panel.button(keepLocal).click();
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({
    op: "resolve",
    key: conflict.key,
    choice: "local",
  });
});
it("rejects old conflict decisions and does not move focus to a new conflict", () => {
  const f = setup();
  f.panel.open = true;
  f.set({ mode: "on", conflicts: [conflict] });
  const old = f.panel.button(keepLocal);
  old.focus();
  f.set({ mode: "on", conflicts: [{ ...conflict, key: "new", local: "" }] });
  expect(f.panel.text).toContain("Highlight without a note");
  expect(f.document.activeElement).not.toBe(f.panel.button(keepLocal));
  old.click();
  expect(f.dispatch).not.toHaveBeenCalled();
  f.panel.button(keepRemote).click();
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({
    op: "resolve",
    key: "new",
    choice: "remote",
  });
});
it("guards old, revoked, detached and retired actions and purges the private panel", () => {
  const f = setup();
  f.panel.open = true;
  const first = f.panel.button(enable);
  f.set({ mode: "on", conflicts: [conflict] });
  first.click();
  const current = f.panel.button(pause);
  f.active.mockReturnValue(false);
  current.click();
  f.active.mockReturnValue(true);
  f.root.replaceChildren();
  current.click();
  f.root.append(f.panel);
  f.panel.open = false;
  current.click();
  f.panel.open = true;
  f.stop();
  current.click();
  f.set({ mode: "on", conflicts: [conflict] });
  expect(f.panel.text).not.toContain(conflict.local);
  expect(f.panel.all("button")).toHaveLength(0);
  expect(f.dispatch).not.toHaveBeenCalled();
});

it("leaves the selected comparison text intact and keeps private content out of status", () => {
  const f = setup();
  const pair = { ...conflict, remote: "العربية <script>test</script>" };
  f.set({ mode: "on", conflicts: [pair], status: "pending" });
  const note = f.panel
    .all("p")
    .find((node) => node.textContent === pair.remote);
  expect(note?.dir).toBe("auto");
  f.set({ mode: "on", conflicts: [pair], status: "stale" });
  expect(
    f.panel.all("p").find((node) => node.textContent === pair.remote),
  ).toBe(note);
  const status = f.panel
    .all("p")
    .find((node) => node.attributes.get("role") === "status");
  expect(status?.textContent).toContain("changed");
  expect(status?.textContent).not.toContain(pair.remote);
  f.panel.open = true;
  f.panel.button(keepRemote).click();
  expect(f.dispatch).not.toHaveBeenCalled();
  f.panel.button(sync).click();
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ op: "sync" });
});

it("prevents disclosure actions when the outer highlights panel is closed", () => {
  const f = setup();
  const outer = new Element("details");
  f.root.replaceChildren(outer);
  outer.append(f.panel);
  f.panel.open = true;
  f.panel.button(enable).click();
  expect(f.dispatch).not.toHaveBeenCalled();
  outer.open = true;
  f.panel.button(enable).click();
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ op: "enable" });
});
it("clears private contents on a revoked state refresh", () => {
  const f = setup();
  f.set({ mode: "on", conflicts: [conflict] });
  f.active.mockReturnValue(false);
  f.set({ mode: "on", conflicts: [conflict] });
  expect(f.panel.text).not.toContain(conflict.local);
  expect(f.panel.open).toBe(false);
});
it.each(["starting", "failed"] as const)(
  "does not expose activation while %s",
  (mode) => {
    const f = setup();
    f.set({ mode });
    expect(f.panel.all("button")).toHaveLength(0);
    expect(f.panel.text).toMatch(/Checking|unavailable/i);
  },
);
