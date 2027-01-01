import { expect, it, vi } from "vitest";
import { first, position } from "./articles-fixture";
import { Element, installed } from "./folio-fixture";
import { mountArticle, openArticle, type Article } from "./article-reader";
import { prepareOpening } from "./article-opening";
import { summaryInWorker } from "./article-summary-client";
import type { ReadingNavigation } from "./reading-position";
import type { articleHighlights } from "./article-highlights";

const { mount, save, close } = vi.hoisted(() => {
  const save = vi.fn<ReturnType<typeof articleHighlights>["save"]>();
  const close = Object.assign(vi.fn(), { save });
  return { mount: vi.fn<typeof articleHighlights>(() => close), save, close };
});
vi.mock("./article-highlights", () => ({ articleHighlights: mount }));
vi.mock("./article-summary-client", () => ({ summaryInWorker: vi.fn() }));

const rank = vi.mocked(summaryInWorker);
const repeated = "🌲 Snow. Snow.";
const key = "article-summary";
const pairs = Uint32Array.of(8, 13);

/** Deliver the native disclosure mutation independently of the worker reply.
 * @returns Toggle delivery for the observer watching that particular panel.
 */
function disclosureChanges() {
  const watchers = new Map<
    HTMLElement,
    (changes: Partial<MutationRecord>[]) => void
  >();
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(
        private readonly callback: (changes: Partial<MutationRecord>[]) => void,
      ) {}
      observe(target: HTMLElement, options: MutationObserverInit) {
        if (options.attributeFilter?.includes("open"))
          watchers.set(target, this.callback);
      }
      disconnect() {
        for (const [target, callback] of watchers)
          if (callback === this.callback) watchers.delete(target);
      }
    },
  );
  return (panel: Element) => {
    const target = panel as unknown as HTMLDetailsElement;
    target.open = true;
    watchers.get(target)?.([{ target, attributeName: "open", oldValue: null }]);
  };
}

/** Supply the direct-child lookup and article node identity used by Summary.
 * @returns The controlled Folio document and focus probes.
 */
function readerDom() {
  const f = installed();
  const create = f.doc.createElement;
  f.doc.createElement = (tag) => {
    const node = create(tag);
    Object.defineProperties(node, {
      parentNode: { get: () => node.parent },
      firstChild: { get: () => node.children[0] },
      ownerDocument: { get: () => document },
    });
    node.querySelector = (selector) =>
      node.children.find(
        (child) => selector === ":scope > ." + (child as Element).className,
      ) ?? null;
    return node;
  };
  return f;
}

/** Capture navigation and cleanup where the position tracker binds verified nonempty text.
 * @returns The original seek and simulated tracker retirement.
 */
function positionProbe() {
  const seek = vi.fn();
  let dispose = () => {};
  position.mockImplementation((body, _key, controls) => {
    const original = body.textContent;
    if (original) {
      const node = document.createElement("span");
      node.textContent = original;
      body.append(node);
      const navigation: ReadingNavigation = {
        text: original,
        current: () => 0,
        seek,
        span: (start, end) =>
          ({
            commonAncestorContainer: node,
            toString: () => Array.from(original).slice(start, end).join(""),
          }) as unknown as Range,
      };
      dispose = controls.navigate?.(navigation, controls.words) ?? dispose;
    }
    return dispose;
  });
  return {
    seek,
    dispose: () => {
      dispose();
    },
  };
}

/** Mount the reader in the Folio fixture and drive its normal position binder.
 * @param text - Verified source, or null for a failed offline read.
 * @param words - Bound word ends, empty for sources without a pace control.
 * @returns The opening and inspectable reader, worker and scalar navigation.
 */
function reader(
  text: string | null = repeated,
  words = Uint32Array.of(1, 7, 13),
) {
  const f = readerDom();
  const toggle = disclosureChanges();
  const { seek, dispose } = positionProbe();
  const panel = document.createElement("div");
  f.root.append(panel as unknown as Element);
  const list = document.createElement("div");
  const source =
    text !== null
      ? {
          text,
          wordEnds: words,
          generation: first.generation,
          key: undefined,
          digest: "test",
          portable: undefined,
        }
      : undefined;
  const article: Article = {
    summary: { ...first },
    read: () => Promise.resolve(source),
    archive: undefined,
    restoreFocus: (restore) => restore?.(),
  };
  const details = () =>
    f.root
      .find("details")
      .filter((node) => (node as Element).className === key);
  const openSummary = () => {
    const [summary] = details();
    expect.assert(summary);
    toggle(summary as Element);
    return summary;
  };
  return {
    ...f,
    panel,
    list,
    article,
    source,
    seek,
    details,
    openSummary,
    dispose,
    open: () => openArticle(panel, list, article),
  };
}

it("sends only the opened body to the worker and uses the chosen repeated scalar occurrence for both local actions", async () => {
  const f = reader();
  f.article.highlights = { current: () => true, open: vi.fn() };
  rank.mockResolvedValue(pairs);
  save.mockResolvedValue("Saved locally");
  await f.open();
  expect(f.details()).toHaveLength(1);
  const siblings = f
    .details()[0]
    ?.parent?.children.map((node) => (node as Element).className);
  expect(
    siblings?.slice(siblings.indexOf(key) - 1, siblings.indexOf(key) + 1),
  ).toEqual(["article-pace", key]);
  expect(rank).not.toHaveBeenCalled();
  const panel = f.openSummary();
  await vi.waitFor(() => {
    expect(panel.at("blockquote").textContent).toBe("Snow.");
  });
  expect(rank.mock.lastCall?.[0]).toBe(repeated);
  expect(save).not.toHaveBeenCalled();
  await f.button("Highlight").onclick();
  await f.button("Add note").onclick();
  const span = { start: 8, end: 13, quote: "Snow." };
  expect(save.mock.calls).toEqual([
    [span, "highlight"],
    [span, "note"],
  ]);
  await f.button("Jump to sentence").onclick();
  expect(f.seek).toHaveBeenCalledExactlyOnceWith(8);
  expect(f.doc.activeElement?.textContent).toBe(repeated);
  f.article.leave?.();
  expect(close).toHaveBeenCalledOnce();
  expect(panel.isConnected).toBe(false);
});

it("keeps Summary beside Find for a short legacy read without a local editor", async () => {
  const f = reader("🌲", new Uint32Array());
  rank.mockResolvedValue(Uint32Array.of(0, 1));
  await f.open();
  const panel = f.openSummary();
  const siblings = panel.parent?.children ?? [];
  expect((siblings[siblings.indexOf(panel) - 1] as Element).className).toBe(
    "article-find",
  );
  await vi.waitFor(() => {
    expect(panel.at("blockquote").textContent).toBe("🌲");
  });
  expect(panel.find("button").map((node) => node.textContent)).toEqual([
    "Jump to sentence",
  ]);
  expect(mount).not.toHaveBeenCalled();
});

it.each(["", null])(
  "leaves the existing empty or unavailable reader without summary work (%s)",
  async (text) => {
    const f = reader(text);
    await f.open();
    expect(f.details()).toHaveLength(0);
    expect(rank).not.toHaveBeenCalled();
  },
);

it("keeps the prevalidated passage anchor and focus return when mounting Summary", async () => {
  const f = reader();
  const restoreFocus = vi.fn();
  mountArticle(f, f.article, { initial: 8, restoreFocus })(
    await prepareOpening(f.article),
  );
  expect(f.details()).toHaveLength(1);
  expect(position.mock.lastCall?.[2].initial).toBe(8);
  expect(f.doc.activeElement?.textContent).toBe(repeated);
  f.article.leave?.();
  expect(restoreFocus).toHaveBeenCalledOnce();
});

it.each([
  "owner",
  "item",
  "generation",
  "session",
  "source",
  "status",
  "dispose",
])(
  "rejects a worker reply and further actions after losing its %s",
  async (loss) => {
    const f = reader();
    let session = true;
    let selected = true;
    f.article.active = () => session;
    f.article.highlights = { current: () => selected, open: vi.fn() };
    let finish!: (reply: Uint32Array) => void;
    rank.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await f.open();
    const panel = f.openSummary();
    const request = rank.mock.lastCall;
    expect.assert(request);
    if (loss === "owner") {
      const replacement = document.createElement("div");
      f.root.append(replacement as unknown as Element);
      mountArticle({ panel: replacement, list: f.list }, f.article);
    }
    if (loss === "item") f.article.summary.id = "replacement";
    if (loss === "generation") f.article.summary.generation++;
    if (loss === "session") session = false;
    if (loss === "source") selected = false;
    const status = f.root
      .find("div")
      .find((node) =>
        node.setAttribute.mock.calls.some(
          (args) => args[1] === "Article actions",
        ),
      );
    expect.assert(status);
    if (loss === "status") (status as Element).remove();
    if (loss === "dispose") f.dispose();
    expect(request[3]()).toBe(false);
    expect(request[2].aborted).toBe(loss === "dispose");
    finish(pairs);
    await Promise.resolve();
    expect(panel.find("blockquote")).toHaveLength(0);
    expect(save).not.toHaveBeenCalled();
    f.dispose();
    expect(panel.isConnected).toBe(false);
  },
);

it("leaves the current body readable when its reread generation disagrees", async () => {
  const f = reader();
  expect.assert(f.source);
  f.source.generation++;
  await f.open();
  expect(position.mock.lastCall?.[0].textContent).toBe(repeated);
  expect(f.details()).toHaveLength(0);
});

it("keeps the opening pinned when row metadata mutates during its body read", async () => {
  const f = reader();
  const pending = f.open();
  f.article.summary.id = "other";
  await pending;
  expect(f.details()).toHaveLength(0);
  expect(position.mock.lastCall?.[0].textContent).toBe(repeated);
});

it("keeps local ranking available when the storage digest is unavailable", async () => {
  const f = reader();
  f.article.highlights = { current: () => true, open: vi.fn() };
  f.article.read = () =>
    Promise.resolve(f.source && { ...f.source, digest: undefined });
  await f.open();
  expect(f.details()).toHaveLength(1);
  expect(mount).not.toHaveBeenCalled();
});
