import { expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { installed, type Element } from "./folio-fixture";
import { folioPosition, type PositionState } from "./folio-position";

await initializeStore({ module_or_path: browserStoreBinary() });
const id = (n: number) =>
  "item:550e8400-e29b-41d4-a716-" + String(n).padStart(12, "0");
const [a, b, c, d, h] = [id(1), id(2), id(3), id(4), id(5)] as const;
const expected = [a, h, b, c, d];
const shown = [a, b, c, d].map((id, index) => ({
  id,
  title: ["<雪>", "<雪>", "", "長".repeat(1000)][index] ?? "",
}));
const state: PositionState = { expected, shown, source: b, ready: true };

/** Mount a verified selection with real Wasm and synthetic reader controls.
 * @returns Panel, input events and submission spy.
 */
function mounted() {
  const { root, doc } = installed();
  const send = vi
    .fn<(choice: { items: string[]; expected: string[] }) => Promise<void>>()
    .mockResolvedValue(undefined);
  const { element, paint } = folioPosition(send);
  const panel = element as unknown as Element;
  const list = doc.createElement("div");
  list.className = "folio-list";
  const toolbar = doc.createElement("div");
  toolbar.className = "folio-selection";
  toolbar.setAttribute("role", "group");
  toolbar.setAttribute("aria-label", "Selected articles");
  const cancel = Object.assign(doc.createElement("button"), {
    type: "button",
    textContent: "Cancel",
    disabled: false,
  });
  toolbar.append(cancel, panel);
  list.append(toolbar);
  root.append(list);
  paint(state);
  const select = panel.at("select");
  const button = panel.at("button") as Element & { disabled: boolean };
  const choose = (index: number) => {
    select.value = String(index);
    select.onchange();
  };
  return { send, paint, select, button, panel, doc, choose, cancel };
}

it("names every native option by position, submits only explicitly and keeps hidden slots in both directions", async () => {
  const { select, button, send, paint, choose } = mounted();
  expect(select.setAttribute).toHaveBeenCalledWith(
    "aria-label",
    "Position in this list",
  );
  expect(button.textContent).toBe("Move here");
  expect(button.disabled).toBe(true);
  expect(select.value).toBe("1");
  const titles = select.children.map((o) => o.textContent);
  expect(titles).toHaveLength(4);
  expect(titles[0]).toContain("<雪>");
  expect(titles[1]).toContain("2");
  expect(titles[2]).toContain("Untitled");
  expect(titles.join("")).not.toContain("item:");
  choose(3);
  expect(send).not.toHaveBeenCalled();
  await button.onclick();
  expect(send).toHaveBeenCalledWith({ expected, items: [a, h, c, d, b] });
  paint({ ...state, source: d });
  choose(0);
  await button.onclick();
  expect(send).toHaveBeenLastCalledWith({ expected, items: [d, h, a, b, c] });
  expect(send.mock.calls[0]?.[0].expected).not.toBe(expected);
});

it("keeps the chosen target through verification and retires stale selection and target handlers", async () => {
  const { select, button, paint, choose, send, doc } = mounted();
  select.focus();
  choose(3);
  const old = button.onclick;
  paint({ ...state, ready: false });
  await old();
  expect(button.disabled).toBe(true);
  paint({ ...state, expected: [...expected], shown: [...shown] });
  expect(doc.activeElement).toBe(select);
  expect(select.value).toBe("3");
  expect(button.disabled).toBe(false);
  choose(0);
  await old();
  const second = button.onclick;
  paint(undefined);
  paint(state);
  choose(0);
  await second();
  expect(send).not.toHaveBeenCalled();
});

it("holds one in-flight request and rejects stale or invalid choices", async () => {
  const { send, button, select, paint, choose } = mounted();
  let done: () => void = () => {};
  send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        done = resolve;
      }),
  );
  choose(3);
  const click = button.onclick;
  const pending = click();
  paint(state);
  await click();
  await button.onclick();
  expect(send).toHaveBeenCalledTimes(1);
  done();
  await pending;
  choose(3);
  select.value = "-1";
  await button.onclick();
  select.onchange();
  expect(button.disabled).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

it("retires changed membership, complete order and visible order, including in-place mutations", async () => {
  const { send, button, select, paint, choose } = mounted();
  const complete = [...expected];
  paint({ ...state, expected: complete });
  choose(3);
  const stale = button.onclick;
  complete.splice(1, 1);
  paint({ ...state, expected: complete });
  expect(select.value).toBe("1");
  choose(3);
  await stale();
  const staleMembership = button.onclick;
  paint({ ...state, shown: shown.slice(1) });
  await staleMembership();
  expect(select.value).toBe("0");
  paint({ ...state, shown: [...shown].reverse() });
  choose(0);
  await button.onclick();
  expect(send).not.toHaveBeenCalled();
  paint(state);
  choose(3);
  await button.onclick();
  expect(send).toHaveBeenCalledTimes(1);
});

it("hides unsupported snapshots before making controls available", () => {
  const { paint, panel, send } = mounted();
  for (const input of [
    undefined,
    { ...state, shown: shown.slice(0, 1) },
    { ...state, source: h },
    { ...state, expected: Array<string>(257).fill(a) },
    { ...state, expected: [a, b + "雪".repeat(40000)] },
    {
      ...state,
      shown: [
        ...shown,
        { id: "item:00000000-0000-0000-0000-000000000000", title: "Invalid" },
      ],
    },
  ]) {
    paint(input);
    expect(panel.hidden).toBe(true);
  }
  expect(send).not.toHaveBeenCalled();
});

it("retires failed submissions and lets fresh verification enable another move", async () => {
  const { send, paint, choose, panel, button, select } = mounted();
  send.mockRejectedValueOnce(Error("stale"));
  choose(3);
  await button.onclick();
  expect(panel.at("span", 1).textContent).toContain("selection changed");
  expect(button.disabled).toBe(true);
  paint(state);
  choose(0);
  expect(panel.at("span", 1).textContent).toBe("");
  expect(button.disabled).toBe(false);
  const stale = button.onclick;
  paint({ ...state, source: c });
  expect(select.value).toBe("2");
  choose(0);
  await stale();
  expect(send).toHaveBeenCalledTimes(1);
  await button.onclick();
  expect(send).toHaveBeenCalledTimes(2);
});

it("preserves the selected slot across renamed titles and respects focus moved elsewhere", () => {
  const { select, button, doc, paint, choose, cancel } = mounted();
  select.focus();
  choose(3);
  paint({ ...state, ready: false });
  expect(button.disabled).toBe(true);
  expect(cancel.disabled).toBe(false);
  cancel.focus();
  expect(doc.activeElement).toBe(cancel);
  paint({ ...state, shown: shown.map((row) => ({ ...row, title: "新" })) });
  expect(doc.activeElement).toBe(cancel);
  expect(select.value).toBe("3");
  expect(select.children[3]?.textContent).toContain("新");
});

it("accepts the supported snapshot limit and gives the sender detached complete arrays", async () => {
  const { send, paint, choose, button } = mounted();
  const original = Array.from({ length: 256 }, (_, i) => id(i + 1));
  const baseline = [...original];
  const rows = original.map((id) => ({ id, title: "Article" }));
  paint({ expected: original, shown: rows, source: a, ready: true });
  choose(255);
  original.reverse();
  rows.reverse();
  await button.onclick();
  expect(send).toHaveBeenCalledWith({
    items: [...baseline.slice(1), a],
    expected: baseline,
  });
});
