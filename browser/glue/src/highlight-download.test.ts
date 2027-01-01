import { afterEach, expect, it, vi } from "vitest";
import type { NoteFormat } from "./article-highlight-store";
import { highlightDownload } from "./highlight-download";
import { add, edit, store } from "./article-highlight-store-fixture";

const title = "Saved article";
const failure = "Unable to export notes";
const url = "blob:notes";
type Export = (title: string, format: NoteFormat) => Promise<string>;

class Control {
  children: Control[] = [];
  parentNode: Control | null = null;
  value = "";
  textContent = "";
  className = "";
  type = "";
  hidden = false;
  disabled = false;
  download = "";
  href = "";
  attributes = new Map<string, string>();
  click = vi.fn();
  onclick: (() => Promise<void>) | null = null;
  constructor(public tag: string) {}
  get isConnected(): boolean {
    return this.tag === "root" || this.parentNode?.isConnected === true;
  }
  append(...children: Control[]) {
    for (const child of children) child.parentNode = this;
    this.children.push(...children);
  }
  detach() {
    if (this.parentNode) {
      const children = this.parentNode.children;
      children.splice(children.indexOf(this), 1);
    }
    this.parentNode = null;
  }
  contains(node: Control): boolean {
    return node === this || this.children.some((child) => child.contains(node));
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
  }
  find(tag: string): Control[] {
    return [
      ...(this.tag === tag ? [this] : []),
      ...this.children.flatMap((child) => child.find(tag)),
    ];
  }
}

/** Supply removal record delivery and draining to test a same-turn reattachment.
 * @returns Removal queue, notification and observer cleanup probes.
 */
function removalEvents() {
  type Record = { removedNodes: Control[] };
  let callback: (records: Record[]) => void = () => {};
  const records: Record[] = [];
  const disconnect = vi.fn();
  const takeRecords = () => records.splice(0);
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(notify: typeof callback) {
        callback = notify;
      }
      observe = vi.fn();
      disconnect = disconnect;
      takeRecords = takeRecords;
    },
  );
  return {
    record: (node: Control) => records.push({ removedNodes: [node] }),
    notify: () => {
      callback(takeRecords());
    },
    disconnect,
    callback: () => callback,
  };
}

/** Mount the actual download controls with a fake browser download sink.
 * @param exportNotes - Export method scoped to this article.
 * @returns Controls, liveness and observers of the downloaded file.
 */
function setup(exportNotes: Export) {
  const link = new Control("a");
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue(url);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const events = removalEvents();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("document", {
    createElement: (tag: string) => (tag === "a" ? link : new Control(tag)),
  });
  const current = vi.fn(() => true);
  const save = highlightDownload({ exportNotes }, title, current);
  const panel = save.panel as unknown as Control;
  const root = new Control("root");
  root.append(panel);
  const [caption] = panel.find("label");
  const [format] = panel.find("select");
  const [submit] = panel.find("button");
  const [status] = panel.find("p");
  if (!caption || !format || !submit || !status)
    throw Error("Missing download controls");
  return {
    save,
    panel,
    root,
    caption,
    format,
    submit,
    status,
    current,
    create,
    revoke,
    link,
    events,
  };
}

/** Construct a manually completed export to simulate an outstanding read.
 * @returns Pending document and callback to resolve its contents.
 */
function deferred() {
  let resolve!: (value: string) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<string>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("downloads the chosen UTF-8 document only by explicit request and cleans up every URL", async () => {
  await store.change(add);
  await store.change(edit);
  const ui = setup(store.exportNotes);
  expect(ui.panel.className).toBe("highlight-download");
  expect(ui.panel.hidden).toBe(true);
  expect(ui.caption.textContent).toBe("Notes format");
  expect(ui.caption.contains(ui.format)).toBe(true);
  expect(
    ui.format
      .find("option")
      .map((option) => [option.value, option.textContent]),
  ).toEqual([
    ["text", "Plain text"],
    ["markdown", "Markdown"],
    ["html", "HTML"],
    ["json", "JSON"],
  ]);
  expect(ui.format.value).toBe("text");
  expect(ui.submit.textContent).toBe("Export notes");
  expect(ui.submit.type).toBe("button");
  expect(ui.status.attributes.get("role")).toBe("status");
  expect(ui.create).not.toHaveBeenCalled();
  ui.save.present(true);
  expect(ui.panel.hidden).toBe(false);
  for (const [format, extension, mime] of [
    ["text", "txt", "text/plain"],
    ["markdown", "md", "text/markdown"],
    ["html", "html", "text/html"],
    ["json", "json", "application/json"],
  ] as const) {
    const expected = await store.exportNotes(title, format);
    ui.format.value = format;
    await ui.submit.onclick?.();
    const blob = ui.create.mock.calls.at(-1)?.[0] as Blob;
    expect(blob.type).toBe(mime + ";charset=utf-8");
    expect(await blob.text()).toBe(expected);
    expect(ui.link.download).toBe("openpaper-notes." + extension);
    expect(ui.link.href).toBe(url);
    expect(ui.status.textContent).toBe("");
    await vi.runAllTimersAsync();
    expect(ui.revoke).toHaveBeenLastCalledWith(url);
  }
  expect(ui.link.click).toHaveBeenCalledTimes(4);
  expect(ui.revoke).toHaveBeenCalledTimes(4);
  ui.save.present(false);
  expect(ui.panel.hidden).toBe(true);
  await ui.submit.onclick?.();
  expect(ui.link.click).toHaveBeenCalledTimes(4);
});

it("prevents duplicate clicks and does not publish a retired or hidden attempt", async () => {
  const first = deferred();
  const next = deferred();
  const exportNotes = vi
    .fn<Export>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(next.promise);
  const ui = setup(exportNotes);
  ui.save.present(true);
  const click = ui.submit.onclick;
  if (!click) throw Error("Missing download action");
  const pending = click();
  expect(ui.submit.disabled).toBe(true);
  expect(ui.format.disabled).toBe(true);
  await click();
  expect(exportNotes).toHaveBeenCalledExactlyOnceWith(title, "text");
  ui.save.present(false);
  ui.save.present(true);
  ui.format.value = "json";
  const current = click();
  first.reject(Error("stale failure"));
  await pending;
  expect(ui.create).not.toHaveBeenCalled();
  expect(ui.status.textContent).toBe("");
  expect(ui.submit.disabled).toBe(true);
  next.resolve("new data");
  await current;
  expect(ui.create).toHaveBeenCalledOnce();
  expect(ui.submit.disabled).toBe(false);
  expect(ui.format.disabled).toBe(false);
  ui.save.stop();
  ui.save.present(true);
  expect(ui.panel.hidden).toBe(true);
  await click();
  expect(exportNotes).toHaveBeenCalledTimes(2);
});

it("cancels an export when the article or either control loses its identity", async () => {
  const pending = deferred();
  const exportNotes = vi
    .fn<Export>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue("fresh");
  const ui = setup(exportNotes);
  ui.save.present(true);
  const first = ui.submit.onclick?.();
  ui.current.mockReturnValue(false);
  pending.resolve("stale");
  await first;
  expect(ui.create).not.toHaveBeenCalled();
  ui.current.mockReturnValue(true);
  ui.format.detach();
  await ui.submit.onclick?.();
  expect(exportNotes).toHaveBeenCalledOnce();
  ui.caption.append(ui.format);
  ui.panel.detach();
  await ui.submit.onclick?.();
  expect(exportNotes).toHaveBeenCalledOnce();
  ui.root.append(ui.panel);
  await ui.submit.onclick?.();
  expect(ui.create).toHaveBeenCalledOnce();
});

it("invalidates a pending download on disconnection even when reattached before completion", async () => {
  const old = deferred();
  const later = deferred();
  const exportNotes = vi
    .fn<Export>()
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(later.promise);
  const ui = setup(exportNotes);
  ui.save.present(true);
  const first = ui.submit.onclick?.();
  const retired = ui.events.callback();
  ui.events.record(new Control("unrelated"));
  ui.events.notify();
  expect(ui.submit.disabled).toBe(true);
  ui.panel.detach();
  ui.events.record(ui.panel);
  ui.root.append(ui.panel);
  ui.events.notify();
  expect(ui.submit.disabled).toBe(false);
  old.resolve("stale");
  await first;
  expect(ui.create).not.toHaveBeenCalled();
  const second = ui.submit.onclick?.();
  retired([{ removedNodes: [ui.panel] }]);
  expect(ui.submit.disabled).toBe(true);
  ui.submit.detach();
  ui.events.record(ui.submit);
  ui.panel.append(ui.submit);
  later.resolve("stale again");
  await second;
  expect(ui.create).not.toHaveBeenCalled();
  expect(ui.events.disconnect).toHaveBeenCalledTimes(2);
});

it("permits retrying a load or local download failure and never exposes errors", async () => {
  const exportNotes = vi
    .fn<Export>()
    .mockRejectedValueOnce(Error("private binding id"))
    .mockResolvedValue("notes");
  const ui = setup(exportNotes);
  ui.save.present(true);
  await ui.submit.onclick?.();
  expect(ui.status.textContent).toContain(failure);
  expect(ui.status.textContent).not.toContain("private binding id");
  expect(ui.submit.disabled).toBe(false);
  ui.create.mockImplementationOnce(() => {
    throw Error("private path");
  });
  await ui.submit.onclick?.();
  expect(ui.status.textContent).toContain(failure);
  expect(ui.status.textContent).not.toContain("private path");
  expect(ui.submit.disabled).toBe(false);
  ui.format.value = "invalid";
  await ui.submit.onclick?.();
  expect(ui.status.textContent).toContain(failure);
  expect(exportNotes).toHaveBeenCalledTimes(2);
  ui.format.value = "text";
  await ui.submit.onclick?.();
  expect(ui.status.textContent).toBe("");
  expect(ui.link.click).toHaveBeenCalledOnce();
});
