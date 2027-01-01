import { expect, it, vi } from "vitest";
import { Element, installed } from "./folio-fixture";
import {
  articleTags,
  type TagPanelChoice,
  type TagPanelState,
} from "./article-tags";

const attached = {
  id: "opaque-one",
  title: "<i>Art</i> · Tag 1",
  named: true,
  observed: ["write-a", "write-b"],
};
const other = {
  id: "opaque-two",
  title: "<i>Art</i> · Tag 2",
  named: true,
  observed: [],
};
const unnamed = {
  id: "opaque-three",
  title: "Tag 3",
  named: false,
  observed: [],
};
const create = "Create and add";
const save = "Save tag name";
const remove = "Remove tag";
const add = "Add tag";
const state = (entries: TagPanelState["entries"]): TagPanelState => ({
  entries,
  editable: true,
  busy: false,
  message: "",
});

/** Attach one editor to the installed reader DOM fixture and record explicit choices.
 * @param entries - Verified labels and article memberships supplied to the first paint.
 * @returns Controls and callbacks for this mounted disclosure.
 */
function mount(entries: TagPanelState["entries"]) {
  const f = installed();
  const choose = vi
    .fn<(choice: TagPanelChoice) => Promise<boolean>>()
    .mockResolvedValue(true);
  const validName = vi.fn(() => true);
  const { panel, paint } = articleTags({ choose, validName });
  const dom = panel as unknown as Element;
  f.root.append(dom);
  panel.open = true;
  paint(state(entries));
  const picker = dom.at("select");
  const field = dom.at("input");
  const pick = (id: string) => {
    picker.value = id;
    picker.onchange();
  };
  const status = () =>
    dom
      .find("p")
      .find((p) =>
        p.setAttribute.mock.calls.some(
          ([k, v]) => k === "role" && v === "status",
        ),
      )?.textContent;
  return {
    ...f,
    panel,
    dom,
    paint,
    choose,
    validName,
    picker,
    pick,
    field,
    status,
  };
}

it("creates from an empty library only on explicit submission, validates and keeps a failed draft", async () => {
  const f = mount([]);
  expect(f.dom.at("summary").textContent).toMatch(/^Tags/);
  expect(f.dom.find("form")).toHaveLength(0);
  expect(
    f.dom.find("p").some((p) => p.textContent.includes("cannot be changed")),
  ).toBe(true);
  f.field.value = " sketch ";
  f.validName.mockReturnValueOnce(false);
  await f.button(create).onclick();
  expect(f.validName).toHaveBeenCalledWith(" sketch ");
  expect(f.choose).not.toHaveBeenCalled();
  expect(f.status()).toMatch(/128 UTF-8 bytes/);
  f.field.value = "sketch";
  f.choose.mockRejectedValueOnce(Error("private failure"));
  await f.button(create).onclick();
  expect(f.field.value).toBe("sketch");
  expect(f.status()).toMatch(/try again/i);
  await f.button(create).onclick();
  expect(f.choose).toHaveBeenCalledWith({ kind: "create", name: "sketch" });
  expect(f.field.value).toBe("");
  expect(f.dom.find("option")).toHaveLength(1);
});

it("shows retry guidance when a failed save only repaints stale status", async () => {
  const f = mount([unnamed]);
  const previous = { ...state([unnamed]), message: "Tag added." };
  f.paint(previous);
  f.field.value = "Studio";
  f.choose.mockImplementationOnce(() => {
    f.paint({ ...previous });
    return Promise.resolve(false);
  });
  await f.button(save).onclick();
  expect(f.status()).toBe(
    "Tag change could not be confirmed. Check the current tags and try again.",
  );
});

it("uses literal disambiguated titles and freezes the exact clicked observations without optimistic changes", async () => {
  const obs = [...attached.observed];
  const f = mount([{ ...attached, observed: obs }, other]);
  expect(f.picker.children.map((o) => o.textContent)).toEqual(
    expect.arrayContaining([attached.title, other.title]),
  );
  expect(f.dom.at("li").textContent).toBe(attached.title);
  expect(f.dom.find("i")).toHaveLength(0);
  f.pick(other.id);
  expect(f.choose).not.toHaveBeenCalled();
  await f.button(add).onclick();
  expect(f.choose).toHaveBeenLastCalledWith({ kind: "add", tag: other.id });
  f.pick(attached.id);
  const stale = f.button(remove);
  await stale.onclick();
  await stale.onclick();
  expect(f.choose).toHaveBeenCalledTimes(2);
  obs.push("late");
  expect(f.choose).toHaveBeenLastCalledWith({
    kind: "remove",
    tag: attached.id,
    observed: ["write-a", "write-b"],
  });
  expect(f.dom.at("li").textContent).toBe(attached.title);
  stale.focus();
  f.paint(state([{ ...attached, observed: [] }, other]));
  expect(f.doc.activeElement).toBe(f.picker);
  await stale.onclick();
  expect(f.choose).toHaveBeenCalledTimes(2);
});

it("preserves a focused name through polls and public label changes, then retires it on navigation", async () => {
  const second = { ...unnamed, id: "opaque-four", title: "Tag 4" };
  const f = mount([unnamed, second, other]);
  f.pick(unnamed.id);
  f.field.focus();
  f.field.value = "draft";
  f.paint(state([unnamed, second, { ...other, title: "New label · Tag 2" }]));
  expect(f.doc.activeElement).toBe(f.field);
  expect(f.field.value).toBe("draft");
  const stale = f.button(save).onclick;
  f.pick(second.id);
  expect(f.field.value).toBe("");
  await stale();
  expect(f.choose).not.toHaveBeenCalled();
  f.field.value = "Studio";
  f.choose.mockResolvedValueOnce(false);
  await f.button(save).onclick();
  expect(f.field.value).toBe("Studio");
  await f.button(save).onclick();
  expect(f.choose).toHaveBeenCalledWith({
    kind: "name",
    tag: second.id,
    name: "Studio",
  });
  expect(f.field.value).toBe("");
  f.paint(state([unnamed, { ...second, named: true }, other]));
  expect(
    f.dom
      .find("button")
      .filter((b) => b.textContent === save && b.isConnected && !b.hidden),
  ).toHaveLength(0);
});

it("blocks repeats, retired handlers and read-only writes while preserving confirmed labels and status", async () => {
  const f = mount([attached, other]);
  f.pick(attached.id);
  let release!: (ok: boolean) => void;
  f.choose.mockReturnValueOnce(
    new Promise<boolean>((done) => {
      release = done;
    }),
  );
  const old = f.button(remove).onclick;
  const first = old();
  await old();
  expect(f.choose).toHaveBeenCalledOnce();
  f.paint({ ...state([attached, other]), busy: true, message: "Saving…" });
  release(true);
  await first;
  await f.button(remove).onclick();
  expect(f.choose).toHaveBeenCalledOnce();
  f.paint({ ...state([attached]), editable: false, message: "Offline" });
  expect(f.status()).toBe("Offline");
  expect(f.dom.at("li").textContent).toBe(attached.title);
  await old();
  f.paint(state([attached]));
  const live = f.button(remove).onclick;
  f.root.replaceChildren();
  await live();
  expect(f.choose).toHaveBeenCalledOnce();
});

it("ignores a late confirmation after navigation and keeps focus and the newer draft", async () => {
  const f = mount([unnamed, other]);
  let release!: (ok: boolean) => void;
  f.choose.mockReturnValueOnce(
    new Promise<boolean>((done) => {
      release = done;
    }),
  );
  f.field.value = "first";
  const pending = f.button(save).onclick();
  f.pick(other.id);
  f.pick(unnamed.id);
  f.field.focus();
  f.field.value = "second";
  release(true);
  await pending;
  expect(f.field.value).toBe("second");
  expect(f.doc.activeElement).toBe(f.field);
  f.button(save).focus();
  await f.button(save).onclick();
  expect(f.doc.activeElement).toBe(f.picker);
});

it("retires the previously observed removal when the article gains another addition", async () => {
  const f = mount([attached]);
  const original = f.button(remove);
  f.paint(
    state([{ ...attached, observed: [...attached.observed, "write-c"] }]),
  );
  await original.onclick();
  expect(f.choose).not.toHaveBeenCalled();
  await f.button(remove).onclick();
  expect(f.choose).toHaveBeenCalledWith({
    kind: "remove",
    tag: attached.id,
    observed: ["write-a", "write-b", "write-c"],
  });
});

it("keeps the open footer width and touch target rules scoped to article tags", async () => {
  const fs = await vi.importActual<{
    readFileSync: (path: URL, encoding: "utf8") => string;
  }>("node:fs");
  const css = fs.readFileSync(
    new URL("../folio-reader.css", import.meta.url),
    "utf8",
  );
  expect(css).toMatch(
    /\.article-tags\[open\][^{]*\{[^}]*flex(?:-basis)?:[^;]*100%/,
  );
  expect(css).toMatch(/\.article-tags [^{]+\{[^}]*min-height: 44px/);
});

it.each(["keyboard", "later pointer"])(
  "blocks a repeat on the replacement action and accepts a deliberate %s reversal",
  async (mode) => {
    const f = mount([other]);
    const selected = state([{ ...other, observed: ["new-add"] }]);
    f.choose.mockImplementationOnce(() => {
      f.paint(selected);
      return Promise.resolve(true);
    });
    const click = (title: string, detail: number, timeStamp: number) => {
      const target = f.button(title);
      const handle: (event: object) => Promise<void> | void = target.onclick;
      return handle({ target, detail, timeStamp, clientX: 32, clientY: 64 });
    };
    await click(add, 1, 1000);
    await click(remove, 1, 1050);
    expect(f.choose).toHaveBeenCalledTimes(1);
    if (mode === "keyboard") await click(remove, 0, 1060);
    else await click(remove, 1, 2500);
    expect(f.choose).toHaveBeenLastCalledWith({
      kind: "remove",
      tag: other.id,
      observed: ["new-add"],
    });
  },
);

it.each([false, true])(
  "preserves a pending same-tag draft across read-only until confirmation settles with %s",
  async (confirmed) => {
    const f = mount([unnamed]);
    let release!: (confirmed: boolean) => void;
    f.choose.mockReturnValueOnce(
      new Promise<boolean>((done) => {
        release = done;
      }),
    );
    f.field.value = "Studio";
    f.button(save).focus();
    const pending = f.button(save).onclick();
    f.paint({ ...state([unnamed]), editable: false, message: "Offline" });
    expect(f.doc.activeElement).toBe(f.dom.at("summary"));
    expect(f.status()).toBe("Offline");
    expect(f.dom.find("button")).toHaveLength(0);
    release(confirmed);
    await pending;
    f.paint(state([unnamed]));
    expect(f.field.value).toBe(confirmed ? "" : "Studio");
    expect(f.doc.activeElement).toBe(f.dom.at("summary"));
  },
);
