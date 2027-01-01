import { afterEach, expect, it, vi } from "vitest";
import { bindArticleFullscreen } from "./article-fullscreen";

class ElementStub {
  children: ElementStub[] = [];
  textContent = "";
  isConnected = true;
  inReader = true;
  dir = "";
  focus = vi.fn();
  remove = vi.fn();
  append(...children: ElementStub[]) {
    this.children.push(...children);
  }
  setAttribute = vi.fn();
  constructor(readonly tag: string) {}
}

/** Control independent focus, full-screen and print media transitions.
 * @returns The DOM and window used for this article's lifetime.
 */
function printBrowser() {
  const media = Object.assign(new EventTarget(), { matches: false });
  const win = Object.assign(new EventTarget(), { matchMedia: () => media });
  const focus = new ElementStub("input");
  const doc = Object.assign(new EventTarget(), {
    body: new ElementStub("body"),
    activeElement: focus,
    fullscreenEnabled: true,
    fullscreenElement: null as object | null,
    exitFullscreen: vi.fn(() => Promise.resolve()),
    createElement: (tag: string) => new ElementStub(tag),
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("HTMLElement", ElementStub);
  return { media, focus, doc, win };
}

/** Mount one verified Folio opening in a browser with controllable print signals.
 * @param withSource - Whether the saved article has a printable original URL.
 * @returns Events and captured siblings belonging to this opening.
 */
function opening(withSource = true) {
  const { media, focus, doc, win } = printBrowser();
  const copies: ElementStub[] = [];
  const heading = { textContent: "<b>An article</b>", dir: "auto" };
  const url = { textContent: "https://example.invalid/", dir: "ltr" };
  const target = Object.assign(new ElementStub("div"), {
    requestFullscreen: vi.fn(),
    contains: (node: ElementStub) =>
      node === focus && focus.inReader && focus.isConnected,
    after: (node: ElementStub) => copies.push(node),
    querySelector: (selector: string) =>
      new Map<string, object | null>([
        [":scope > h2", heading],
        [":scope > small.folio-url", withSource ? url : null],
        // Native preview can take window focus while the document remembers its active control.
        [":focus", null],
      ]).get(selector),
  });
  const active = vi.fn(() => true);
  const element = new ElementStub("div") as unknown as HTMLElement;
  const body = Object.assign(new ElementStub("div"), {
    textContent: "<em>Literal</em>\n😀",
  });
  const stop = bindArticleFullscreen(
    { target: target as unknown as HTMLElement, active },
    {
      body: body as unknown as HTMLElement,
      panel: element as HTMLDetailsElement,
      fields: element,
      summary: element,
    },
    vi.fn(),
  );
  const switchTo = (owner: object | null) => {
    doc.fullscreenElement = owner;
    doc.dispatchEvent(new Event("fullscreenchange"));
  };
  const signal = (name: string) => win.dispatchEvent(new Event(name));
  return {
    stop,
    copies,
    target,
    active,
    switchTo,
    signal,
    body,
    doc,
    media,
    focus,
  };
}

afterEach(() => vi.unstubAllGlobals());

it("does not capture a control that joins the reader after printing starts", () => {
  const ui = opening();
  ui.switchTo(ui.target);
  ui.focus.inReader = false;
  ui.signal("beforeprint");
  ui.focus.inReader = true;
  ui.doc.activeElement = ui.doc.body;
  ui.signal("afterprint");
  expect(ui.focus.focus).not.toHaveBeenCalled();
  ui.stop?.();
});

it.each(["lost", "moved", "retired", "detached", "inactive"])(
  "restores only the original focus after preview, when %s",
  (state) => {
    const ui = opening();
    ui.switchTo(ui.target);
    ui.signal("beforeprint");
    ui.doc.activeElement =
      state === "moved" ? new ElementStub("button") : ui.doc.body;
    ui.media.matches = true;
    ui.signal("beforeprint");
    ui.signal("afterprint");
    expect(ui.focus.focus).not.toHaveBeenCalled();
    if (state === "retired") ui.stop?.();
    if (state === "detached") ui.focus.isConnected = false;
    if (state === "inactive") ui.active.mockReturnValue(false);
    ui.media.matches = false;
    ui.media.dispatchEvent(new Event("change"));
    expect(ui.focus.focus.mock.calls).toEqual(
      state === "lost" ? [[{ preventScroll: true }]] : [],
    );
    expect(ui.copies[0]?.remove).toHaveBeenCalledOnce();
    ui.stop?.();
  },
);

it.each([true, false])(
  "prints only the literal article with original URL present=%s",
  (withSource) => {
    const ui = opening(withSource);
    ui.signal("beforeprint");
    ui.switchTo({});
    ui.signal("beforeprint");
    expect(ui.copies).toHaveLength(0);
    ui.switchTo(ui.target);
    ui.signal("beforeprint");
    ui.signal("beforeprint");
    expect(ui.copies).toHaveLength(1);
    expect(
      ui.copies[0]?.children.map(({ tag, textContent }) => [tag, textContent]),
    ).toEqual([
      ["h2", "<b>An article</b>"],
      ...(withSource ? [["small", "https://example.invalid/"]] : []),
      ["div", ui.body.textContent],
    ]);
    ui.signal("afterprint");
    ui.signal("afterprint");
    expect(ui.copies[0]?.remove).toHaveBeenCalledOnce();
    ui.signal("beforeprint");
    expect(ui.copies).toHaveLength(2);
    ui.stop?.();
    expect(ui.copies[1]?.remove).toHaveBeenCalledOnce();
    ui.signal("beforeprint");
    expect(ui.copies).toHaveLength(2);
  },
);

it.each(["exit", "ownership", "account"])(
  "discards print content on %s changes",
  (reason) => {
    const ui = opening();
    ui.switchTo(ui.target);
    ui.signal("beforeprint");
    if (reason === "account") ui.active.mockReturnValue(false);
    else ui.switchTo(reason === "exit" ? null : {});
    ui.signal("beforeprint");
    expect(ui.copies).toHaveLength(1);
    expect(ui.copies[0]?.remove).toHaveBeenCalledOnce();
    expect(ui.doc.exitFullscreen).not.toHaveBeenCalled();
    ui.stop?.();
  },
);
