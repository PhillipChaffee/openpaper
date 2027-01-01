import { beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { deliverOrder } from "./order-delivery";
import {
  editable,
  pending,
  start,
  type Interactive,
} from "./folio-selection-fixture";
import { first, list, search } from "./articles-fixture";
import { SessionRejected } from "./session";
import { StaleArticleSelection } from "./archive-outbox-store";

vi.mock("./order-delivery", () => ({ deliverOrder: vi.fn() }));
await initializeStore({ module_or_path: browserStoreBinary() });

const deliver = vi.mocked(deliverOrder);
const id = (n: number) =>
  "item:550e8400-e29b-41d4-a716-" + String(n).padStart(12, "0");
const [a, b, c, d, e] = [id(1), id(2), id(3), id(4), id(5)] as const;
const expected = [c, b, e, d, a];
const summaries = [a, b, c, d, e].map((id, i) => ({
  ...first,
  id,
  title: String(i),
  lifecycle:
    id === b
      ? ("Archived" as const)
      : id === d
        ? ("Trashed" as const)
        : first.lifecycle,
}));
const snapshot = (order = expected) => ({
  summaries,
  folders: [],
  organization: { order, tags: [], memberships: [] },
});
const move = "Move here";
const cancel = "Cancel";
const position = "Position in this list";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { onLine: true });
  deliver.mockResolvedValue("Accepted");
});

const mount = async (manual = true, data = snapshot()) => {
  list.mockResolvedValueOnce(data);
  const f = await editable();
  list.mockResolvedValue(data);
  const order = f.root.at("select");
  const button = f.control(move);
  const select = button.parent?.at("select") as Interactive;
  const choose = (i: number) => {
    select.value = String(i);
    select.onchange();
  };
  if (manual) {
    order.value = "manual";
    order.onchange();
    await f.button(start).onclick();
    await f.story().onclick({});
    choose(2);
  }
  return {
    ...f,
    order,
    choose,
    select,
    submit: button,
    panel: select.parent?.parent,
  };
};

it.each([false, true])(
  "offers a single visible story an explicit move in Manual only, phone=%s",
  async (phone) => {
    const { button, order, story, media, select, submit, panel, choose } =
      await mount(false);
    media.matches = phone;
    media.dispatchEvent(new Event("change"));
    await story().onclick({});
    expect(panel?.hidden).toBe(true);
    order.value = "manual";
    order.onchange();
    await button(start).onclick();
    expect(panel?.hidden).toBe(true);
    await story().onclick({});
    expect(panel?.hidden).toBe(false);
    expect(select.setAttribute).toHaveBeenCalledWith("aria-label", position);
    expect(select.children.map((o) => o.textContent)).toEqual([
      "1 · 2",
      "2 · 4",
      "3 · 0",
    ]);
    expect(submit.disabled).toBe(true);
    choose(2);
    expect(submit.disabled).toBe(false);
    const stale = submit.onclick;
    await story(2).onclick({});
    expect(panel?.hidden).toBe(true);
    await stale();
    expect(deliver).not.toHaveBeenCalled();
  },
);

it("sends the last position once and keeps all intervening slots until the confirmed download", async () => {
  const { doc, submit, view, control, refresh, root } = await mount();
  const rows = () =>
    root
      .at("ol")
      .find("strong")
      .map((n) => n.textContent);
  const before = rows();
  const independent = [a, e, c, d, b];
  vi.mocked(view.download).mockImplementationOnce(async () => {
    expect(control(start).disabled).toBe(true);
    expect(rows()).toEqual(before);
    list.mockResolvedValue(snapshot(independent));
    await refresh();
    return true;
  });
  submit.focus();
  const click = submit.onclick;
  const saving = click();
  expect(deliver.mock.calls[0]?.[1].check).not.toThrow();
  await click();
  await saving;
  expect(deliver).toHaveBeenCalledOnce();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    expected,
    items: [e, b, a, d, c],
  });
  expect(view.refresh).toHaveBeenCalledOnce();
  expect(rows()).toEqual(["0", "4", "2", "3", "1"]);
  expect(control(start).disabled).toBe(false);
  expect(doc.activeElement?.textContent).toContain("saved");
  expect(doc.activeElement?.isConnected).toBe(true);
});

it("uses creation order for a filtered first position when the projection is omitted", async () => {
  const data = { summaries, folders: [] };
  list.mockResolvedValueOnce(data);
  const { root, story, button, control } = await editable();
  const order = root.at("select");
  order.value = "manual";
  order.onchange();
  search.mockResolvedValue({ ...data, matches: [e, a] });
  root.at("input").value = "word";
  await root.at("form").onsubmit({ preventDefault() {} });
  await button(start).onclick();
  await story(4).onclick({});
  const submit = control(move);
  const select = submit.parent?.at("select") as Interactive;
  expect(select.value).toBe("1");
  select.value = "0";
  select.onchange();
  await submit.onclick();
  expect(deliver.mock.calls[0]?.[2]).toEqual({
    expected: [a, b, c, d, e],
    items: [e, b, c, d, a],
  });
});

it.each([false, true])(
  "preserves the target and respects focus moved away=%s through unchanged checks",
  async (away) => {
    const { doc, button, refresh, select, submit } = await mount();
    submit.focus();
    const checking = refresh();
    expect(submit.disabled).toBe(true);
    expect(select.disabled).toBe(true);
    if (away) button(cancel).focus();
    await checking;
    expect(doc.activeElement).toBe(away ? button(cancel) : submit);
    expect(select.value).toBe("2");
    expect(submit.disabled).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  },
);

it.each([
  "settings",
  "hidden",
  "retired",
  "disconnected",
  "offline",
  "switched",
])("fences a %s gesture even after the busy transition", async (reason) => {
  const { events, story, submit, current, root, view } = await mount();
  const saving = submit.onclick();
  const guard = deliver.mock.calls[0]?.[1].check;
  expect(guard).not.toThrow();
  if (reason === "settings") {
    location.hash = "#library-settings";
    events.dispatchEvent(new Event("hashchange"));
  } else if (reason === "hidden")
    Object.assign(story().parent as object, { hidden: true });
  else if (reason === "retired") current.mockReturnValue(false);
  else if (reason === "switched") view.binding.remote.library = "different";
  else if (reason === "offline") {
    vi.stubGlobal("navigator", { onLine: false });
    events.dispatchEvent(new Event("offline"));
  } else root.replaceChildren();
  expect(guard).toThrow();
  await saving;
});

it("retires a changed whole order even when the visible projection stays the same", async () => {
  const { button, submit, refresh } = await mount();
  const stale = submit.onclick;
  list.mockResolvedValue(snapshot([c, d, e, b, a]));
  await refresh();
  expect(button(start).hidden).toBe(false);
  await stale();
  expect(deliver).not.toHaveBeenCalled();
});

it("rejects stale selection, disconnected rows, and offline gestures before delivery", async () => {
  const { button, story, submit, events, choose } = await mount();
  const stale = submit.onclick;
  await button(cancel).onclick();
  await button(start).onclick();
  await story().onclick({});
  choose(2);
  await stale();
  const row = story().parent;
  if (!row) throw Error("Missing row");
  row.hidden = true;
  await submit.onclick();
  row.hidden = false;
  vi.stubGlobal("navigator", { onLine: false });
  events.dispatchEvent(new Event("offline"));
  await submit.onclick();
  expect(deliver).not.toHaveBeenCalled();
});

it("does not place a picker on a Trash-only shelf", async () => {
  const { button, story, panel } = await mount(true, {
    ...snapshot(),
    summaries: summaries.map((s) => ({ ...s, lifecycle: "Trashed" as const })),
  });
  await button("Trash").onclick();
  await button(start).onclick();
  await story().onclick({});
  expect(panel?.hidden).toBe(true);
});

it.each([false, true])(
  "describes acceptance if the download throws or the local load fails, local=%s",
  async (local) => {
    const { view, refresh, doc, submit } = await mount();
    vi.mocked(view.download).mockImplementationOnce(async () => {
      if (!local) throw Error("secret");
      list.mockRejectedValueOnce(Error("secret"));
      await refresh();
      return true;
    });
    await submit.onclick();
    expect(doc.activeElement?.textContent).toMatch(/saved.*Download again/u);
    expect(doc.activeElement?.textContent).not.toContain("secret");
  },
);

it.each([
  ["RejectedDeleted", "declined"],
  ["RejectedInvalidState", "declined"],
  ["NoOp", "already"],
] as const)(
  "reports %s without inventing a fresh order",
  async (outcome, message) => {
    const { view, doc, submit } = await mount();
    deliver.mockResolvedValueOnce(outcome);
    await submit.onclick();
    expect(view.download).toHaveBeenCalledOnce();
    expect(doc.activeElement?.textContent).toContain(message);
  },
);

it.each([new SessionRejected("secret"), new StaleArticleSelection()])(
  "recovers safely from %s",
  async (error) => {
    const { view, doc, submit } = await mount();
    deliver.mockRejectedValueOnce(error);
    await submit.onclick();
    expect(view.recheck).toHaveBeenCalledTimes(
      error instanceof SessionRejected ? 1 : 0,
    );
    expect(view.download).not.toHaveBeenCalled();
    expect(doc.activeElement?.textContent).not.toContain("secret");
    expect(doc.activeElement?.textContent).toMatch(/Download|Sign in/u);
  },
);

it("retires the selection for an earlier folder without offering an order retry", async () => {
  const { refresh, button, submit } = await mount();
  pending.mockResolvedValue("folder");
  await refresh();
  expect(button(start).hidden).toBe(false);
  await submit.onclick();
  expect(deliver).not.toHaveBeenCalled();
});
