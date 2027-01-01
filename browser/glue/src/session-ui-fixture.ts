import { vi } from "vitest";
import { sessionKey } from "./session";

/** Create one observable synthetic field for the reader session.
 * @param localName - Expected HTML element name.
 * @returns Small mutable field with browser-like defaults.
 */
function node(localName: string) {
  return { localName, value: "", hidden: false, disabled: false };
}

/** Supply the account picker and optional service controls.
 * @param notice - Observable offline banner.
 * @param notice.textContent - Text displayed while offline.
 * @param minimal - Omit independent account tools when mounting a real picker.
 * @returns Synthetic library template and the retained replica selector.
 */
function libraryTemplate(notice: { textContent: string }, minimal: boolean) {
  const picker = { ...node("select"), add: vi.fn(), onchange: async () => {} };
  const fragment = {
    querySelector: (s: string) => {
      if (s === "#library-session-notice") return notice;
      if (s === "select") return picker;
      if (s === "section") return { ...node(s), replaceChildren: vi.fn() };
      if (
        minimal &&
        s.startsWith("#") &&
        ![
          "#replica-status",
          "#download-articles",
          "#download-status",
          "#replica-create",
        ].includes(s)
      )
        return null;
      if (s === "#folder-status") return node("p");
      if (s === "#folder-recovery") return node("div");
      return node(
        s.startsWith("#") ? (s.endsWith("status") ? "output" : "button") : s,
      );
    },
  };
  const template = {
    localName: "template",
    content: { cloneNode: () => fragment },
  };
  return { picker, template };
}

/** Construct controls from the packaged reader form for interaction and timing tests.
 * @param minimal - Omit optional account controls.
 * @returns Mock form and observable account controls.
 */
export function controls(minimal = false) {
  const input = node("input"),
    secret = node("input"),
    submit = node("button");
  const form = {
    ...node("form"),
    onsubmit: (e: { preventDefault: () => void }) => {
      e.preventDefault();
      return Promise.resolve();
    },
    querySelector: (s: string) =>
      new Map([
        ['[name="username"]', input],
        ['[name="password"]', secret],
        ["button", submit],
      ]).get(s),
  };
  const logout = { ...node("button"), onclick: async () => {} };
  const status = { ...node("output"), offlineNotice: { textContent: "" } },
    view = {
      ...node("section"),
      replaceChildren: vi.fn(),
      querySelector: () => null,
    };
  const { picker, template } = libraryTemplate(status.offlineNotice, minimal);
  const map = new Map<string, unknown>([
    ["#session-login", form],
    ["#session-logout", logout],
    ["#session-status", status],
    ["#session-library", view],
    ["#library-controls", template],
  ]);
  const events = new EventTarget();
  const memory = new Map<string, string>();
  vi.stubGlobal("document", { querySelector: (s: string) => map.get(s) });
  vi.stubGlobal("window", events);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => memory.set(k, v),
    removeItem: (k: string) => memory.delete(k),
  });
  const grant = (device: string) =>
    memory.set(sessionKey, JSON.stringify({ csrf: "synthetic", device }));
  const change = (key: string) =>
    events.dispatchEvent(Object.assign(new Event("storage"), { key }));
  return {
    form,
    submit,
    logout,
    secret,
    status,
    map,
    change,
    memory,
    grant,
    picker,
  };
}
