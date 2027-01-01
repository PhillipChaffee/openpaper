import { afterEach, expect, it, vi } from "vitest";
import { readingStyle } from "./reading-style";
import { movementSubscriber, viewport } from "./reading-position-fixture";

const enter = "Enter full screen";
const exit = "Exit full screen";
const gesture = { isTrusted: true };
const change = "fullscreenchange";

class ElementControl {
  children: ElementControl[] = [];
  textContent = "";
  open = false;
  disabled = false;
  isConnected = true;
  onclick: ((event: { isTrusted: boolean }) => Promise<void> | void) | null =
    null;
  focus = vi.fn();
  setAttribute = vi.fn();
  append(...children: ElementControl[]) {
    this.children.push(...children);
  }
  constructor(readonly tag: string) {}
}

/** Hold a native request across a click, refusal or retirement.
 * @returns Explicit promise controls for this simulated browser.
 */
function pendingRequest() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

class FullscreenDocument extends EventTarget {
  readonly body = document.body;
  readonly createRange = document.createRange.bind(document);
  fullscreenElement: object | null = null;
  exitFullscreen = vi.fn(() => Promise.resolve());
  createElement = (tag: string) => new ElementControl(tag);
  constructor(readonly fullscreenEnabled: boolean) {
    super();
  }
}

/** Bind the real typography and scalar tracker to a controllable browser viewport.
 * @param supported - Browser availability and policy.
 * @returns Native API calls, events and their visible controls.
 */
function setup(supported = "enabled") {
  const view = viewport("20");
  const peer = movementSubscriber();
  view.subscription.connect = peer.connect;
  const doc = new FullscreenDocument(supported !== "disabled");
  if (supported === "missing-exit")
    Reflect.deleteProperty(doc, "exitFullscreen");
  if (supported === "missing-owner")
    Reflect.deleteProperty(doc, "fullscreenElement");
  vi.stubGlobal("document", doc);
  const target = {
    requestFullscreen: vi.fn(() => Promise.resolve()),
    isConnected: true,
  };
  if (supported === "missing")
    Reflect.deleteProperty(target, "requestFullscreen");
  const body = Object.assign(view.body, { focus: vi.fn() });
  const active = vi.fn(() => true);
  const style = readingStyle(body as unknown as HTMLElement, {
    target: target as unknown as HTMLElement,
    active,
  });
  const stop = view.bind("article", style);
  const panel = style.panel as unknown as ElementControl;
  const [summary, fields] = panel.children;
  if (!summary || !fields) throw Error("Missing style disclosure");
  const action = fields.children.find((node) => node.textContent === enter);
  const button = () => {
    if (!action) throw Error("Missing full screen action");
    return action;
  };
  const switchTo = (element: object | null) => {
    doc.fullscreenElement = element;
    doc.dispatchEvent(new Event(change));
  };
  return {
    doc,
    view,
    body,
    peer,
    active,
    panel,
    fields,
    summary,
    action,
    button,
    switchTo,
    stop,
    target,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each(["missing", "disabled", "missing-exit", "missing-owner"])(
  "omits the %s native action and keeps the original choices",
  (support) => {
    const ui = setup(support);
    expect(ui.action).toBeUndefined();
    expect(ui.fields.children.at(-1)?.textContent).toBe("Reset reading style");
    ui.stop();
  },
);

it.each(["browser", "button"])(
  "enters on request, then restores Reading style focus on %s exit",
  async (method) => {
    const ui = setup();
    const action = ui.button();
    expect(
      ui.fields.children.filter(({ tag }) => tag === "button").at(-1),
    ).toBe(action);
    expect(ui.target.requestFullscreen).not.toHaveBeenCalled();
    ui.panel.open = true;
    await action.onclick?.(gesture);
    expect(ui.target.requestFullscreen).toHaveBeenCalledOnce();
    expect(ui.panel.open).toBe(true);
    ui.switchTo(ui.target);
    expect(action.textContent).toBe(exit);
    expect(ui.panel.open).toBe(false);
    expect(ui.body.focus).toHaveBeenCalledOnce();
    if (method === "button") {
      ui.panel.open = true;
      await action.onclick?.(gesture);
    }
    expect(ui.doc.exitFullscreen).toHaveBeenCalledTimes(
      method === "button" ? 1 : 0,
    );
    ui.switchTo(null);
    expect(action.textContent).toBe(enter);
    expect(ui.summary.focus).toHaveBeenCalledOnce();
    ui.switchTo(null);
    expect(ui.summary.focus).toHaveBeenCalledOnce();
    ui.stop();
  },
);

it("preserves the text node, scalar and library progress across entry, resizing and browser exit", async () => {
  const ui = setup();
  const node = ui.body.firstChild;
  const { current } = ui.peer.controls();
  ui.view.onProgress.mockClear();
  await ui.button().onclick?.(gesture);
  ui.body.clientWidth = 50;
  ui.switchTo(ui.target);
  ui.view.callbacks[0]?.();
  expect(ui.body.scrollTop).toBe(40);
  ui.body.clientWidth = 40;
  ui.view.window.dispatchEvent(new Event("resize"));
  ui.body.clientWidth = 100;
  ui.switchTo(null);
  ui.view.callbacks[0]?.();
  expect(ui.body.scrollTop).toBe(20);
  expect(current()).toBe(20);
  expect(ui.body.firstChild).toBe(node);
  expect(ui.peer.move).not.toHaveBeenCalled();
  expect(ui.view.write).not.toHaveBeenCalled();
  expect(ui.view.onProgress).not.toHaveBeenCalled();
  ui.stop();
});

it("announces a refusal, accepts a retry and ignores repeated clicks until a request settles", async () => {
  const ui = setup();
  const request = pendingRequest();
  ui.target.requestFullscreen.mockReturnValueOnce(request.promise);
  const click = ui.button().onclick;
  const first = click?.(gesture);
  void click?.(gesture);
  expect(ui.target.requestFullscreen).toHaveBeenCalledOnce();
  request.reject(Error("Denied"));
  await first;
  const status = ui.fields.children.find((node) =>
    node.setAttribute.mock.calls.some(
      ([name, role]) => name === "role" && role === "status",
    ),
  );
  expect(status?.textContent).toMatch(/try again/i);
  expect(ui.button().disabled).toBe(false);
  expect(ui.body.focus).not.toHaveBeenCalled();
  await click?.(gesture);
  expect(ui.target.requestFullscreen).toHaveBeenCalledTimes(2);
  expect(status?.textContent).toBe("");
  ui.stop();
});

it("ignores unrelated owners, disconnected controls and inactive libraries", async () => {
  const ui = setup();
  const click = ui.button().onclick;
  ui.switchTo({});
  expect(ui.button().disabled).toBe(true);
  await click?.(gesture);
  ui.switchTo(null);
  expect(ui.button().disabled).toBe(false);
  ui.body.isConnected = false;
  await click?.(gesture);
  ui.body.isConnected = true;
  ui.active.mockReturnValue(false);
  await click?.(gesture);
  expect(ui.target.requestFullscreen).not.toHaveBeenCalled();
  expect(ui.doc.exitFullscreen).not.toHaveBeenCalled();
  expect(ui.summary.focus).not.toHaveBeenCalled();
  ui.stop();
});

it.each(["article", "other"])(
  "retires pending entry and unwinds only the %s owner without changing focus",
  async (owner) => {
    const ui = setup();
    const request = pendingRequest();
    ui.target.requestFullscreen.mockReturnValueOnce(request.promise);
    const remove = vi.spyOn(ui.doc, "removeEventListener");
    const click = ui.button().onclick;
    const first = click?.(gesture);
    ui.stop();
    expect(remove).toHaveBeenCalledWith(change, expect.any(Function));
    ui.switchTo(owner === "article" ? ui.target : {});
    request.resolve();
    await first;
    await click?.(gesture);
    expect(ui.doc.exitFullscreen).toHaveBeenCalledTimes(
      owner === "article" ? 1 : 0,
    );
    expect(ui.body.focus).not.toHaveBeenCalled();
    expect(ui.summary.focus).not.toHaveBeenCalled();
    expect(ui.target.requestFullscreen).toHaveBeenCalledOnce();
  },
);

it("ignores scripted clicks and a removed button even when its article is still mounted", async () => {
  const ui = setup();
  const button = ui.button();
  await button.onclick?.({ isTrusted: false });
  button.isConnected = false;
  await button.onclick?.(gesture);
  expect(ui.target.requestFullscreen).not.toHaveBeenCalled();
  ui.stop();
});

it.each([false, true])(
  "exits once on Back with the request settled=%s",
  async (settled) => {
    const ui = setup();
    const request = pendingRequest();
    ui.target.requestFullscreen.mockReturnValueOnce(request.promise);
    const pending = ui.button().onclick?.(gesture);
    ui.switchTo(ui.target);
    request.resolve();
    if (settled) await pending;
    ui.stop();
    await pending;
    ui.switchTo(null);
    expect(ui.doc.exitFullscreen).toHaveBeenCalledOnce();
    expect(ui.summary.focus).not.toHaveBeenCalled();
  },
);

it("keeps the exit action available after refusal and leaves focus alone when a different owner takes over", async () => {
  const ui = setup();
  await ui.button().onclick?.(gesture);
  ui.switchTo(ui.target);
  ui.panel.open = true;
  ui.doc.exitFullscreen.mockRejectedValueOnce(Error("Refused"));
  await ui.button().onclick?.(gesture);
  expect(ui.fields.children.at(-1)?.textContent).toContain("Escape");
  expect(ui.panel.open).toBe(true);
  expect(ui.button().textContent).toBe(exit);
  ui.switchTo({});
  expect(ui.fields.children.at(-1)?.textContent).toBe("");
  ui.switchTo(null);
  expect(ui.summary.focus).not.toHaveBeenCalled();
  ui.stop();
});

it("cleans up document listeners when the library replaces an empty article", () => {
  const view = viewport(null);
  view.body.firstChild = null;
  const doc = new FullscreenDocument(true);
  vi.stubGlobal("document", doc);
  const remove = vi.spyOn(doc, "removeEventListener");
  const style = readingStyle(view.body as unknown as HTMLElement, {
    target: {
      requestFullscreen: vi.fn(),
      isConnected: true,
    } as unknown as HTMLElement,
    active: () => true,
  });
  view.bind(undefined, style);
  view.body.isConnected = false;
  view.callbacks.at(-1)?.();
  expect(remove).toHaveBeenCalledWith(change, expect.any(Function));
});

it("waits for native entry and leaves an open disclosure and its focus alone when a stacked owner exits", async () => {
  const ui = setup();
  ui.target.requestFullscreen.mockImplementation(() => {
    ui.switchTo(ui.target);
    return Promise.resolve();
  });
  await ui.button().onclick?.(gesture);
  ui.panel.open = true;
  ui.switchTo({});
  ui.switchTo(ui.target);
  expect(ui.panel.open).toBe(true);
  expect(ui.body.focus).toHaveBeenCalledOnce();
  expect(ui.summary.focus).not.toHaveBeenCalled();
  expect(ui.button().textContent).toBe(exit);
  expect(ui.button().disabled).toBe(false);
  ui.stop();
});
