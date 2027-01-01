import { beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { deliverOrder } from "./order-delivery";
import {
  editable,
  pending,
  start,
  folder,
  type Interactive,
} from "./folio-selection-fixture";
import { first, list } from "./articles-fixture";
import type { Element } from "./folio-fixture";

vi.mock("./order-delivery", () => ({ deliverOrder: vi.fn() }));
await initializeStore({ module_or_path: browserStoreBinary() });
const send = vi.mocked(deliverOrder);
const retry = "Retry order change";
const items = [
  "item:550e8400-e29b-41d4-a716-446655440000",
  "item:550e8400-e29b-41d4-a716-446655440001",
];
const original = {
  items,
  expected: [...items].reverse(),
  operation: "first",
  sequence: 1,
  bytes: Uint8Array.of(1),
};
const snapshot = {
  summaries: items.map((id) => ({ ...first, id, folder })),
  folders: [folder],
};
const connection = (events: EventTarget, onLine: boolean) => {
  vi.stubGlobal("navigator", { onLine });
  events.dispatchEvent(new Event(onLine ? "online" : "offline"));
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { onLine: true });
  send.mockResolvedValue("Accepted");
  list.mockResolvedValueOnce(snapshot);
});

const mount = async (recovery = false) => {
  if (recovery) pending.mockResolvedValue(original);
  const f = await editable();
  list.mockResolvedValue(snapshot);
  const { button, root, story } = f;
  await button("Folders").onclick();
  const order = root.at("select");
  order.value = "manual";
  order.onchange();
  if (!recovery) {
    await button(start).onclick();
    await story().onclick({});
  }
  const submit = f.control(recovery ? retry : "Move here");
  if (!recovery) {
    const select = submit.parent?.at("select");
    if (!select) throw Error("Missing picker");
    select.value = "1";
    select.onchange();
  }
  const region = root
    .find("div")
    .find((n) => (n as Element).className.includes("folio-order-recovery"));
  if (!region) throw Error("Missing order notice");
  return { ...f, submit, region, status: region.at("span") };
};

it.each([false, true])(
  "retains confirmed progress and focus through offline refresh and reconnect, retry=%s",
  async (recovery) => {
    const { events, view, submit, status, doc, region } = await mount(recovery);
    pending.mockResolvedValue(undefined);
    vi.mocked(view.download).mockImplementationOnce(() => {
      connection(events, false);
      return Promise.resolve(false);
    });
    await submit.onclick();
    expect(status.textContent).toMatch(/saved.*Download again/u);
    expect(region.hidden).toBe(false);
    expect(doc.activeElement).toBe(status);
    connection(events, true);
    expect(status.textContent).toMatch(/saved.*Download again/u);
    expect(doc.activeElement).toBe(status);
    expect(send).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "does not attribute the saved result to a replacement order, retry=%s",
  async (recovery) => {
    const { submit, status, control } = await mount(recovery);
    pending.mockResolvedValue({ ...original, operation: "other", sequence: 2 });
    await submit.onclick();
    expect(status.textContent).toContain("Waiting for confirmation");
    expect(status.textContent).not.toMatch(/saved|Saving/u);
    expect(control(retry).disabled).toBe(false);
    await control(retry).onclick();
    expect(send.mock.calls[1]?.[2].retryOperation).toBe("other");
  },
);

it("revokes send permission even if connectivity returns before the session check", async () => {
  const { events, submit, status, doc, control } = await mount(true);
  const saving = submit.onclick();
  const check = send.mock.calls[0]?.[1].check;
  connection(events, false);
  expect(doc.activeElement).toBe(status);
  expect(status.textContent).toContain("Reconnect");
  connection(events, true);
  expect(check).toThrow();
  await saving;
  expect(control(retry).disabled).toBe(false);
  expect(send).toHaveBeenCalledOnce();
});

it("retires only the order choice, preserving an unrelated selection across reconnect", async () => {
  const { events, submit, control, doc, button } = await mount();
  const stale = submit.onclick;
  submit.focus();
  connection(events, false);
  expect(control(start).hidden).toBe(true);
  expect(doc.activeElement).toBe(button("Cancel"));
  connection(events, true);
  await stale();
  expect(submit.disabled).toBe(true);
  expect(control("Archive").disabled).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("keeps an unsubmitted folder name while an order fails and clears it on a different folder", async () => {
  const { root, submit } = await mount();
  const form = root
    .find("form")
    .find((n) => (n as Element).className === "folder-name-form");
  if (!form) throw Error("Missing name form");
  const input = form.at("input") as Interactive;
  const save = form.at("button") as Interactive;
  await vi.waitFor(() => {
    expect(form.hidden).toBe(false);
  });
  input.value = "Reading";
  send.mockRejectedValueOnce(Error("lost"));
  const saving = submit.onclick();
  expect(save.disabled).toBe(true);
  await form.onsubmit({ preventDefault() {} });
  await saving;
  expect(input.value).toBe("Reading");
  expect(save.disabled).toBe(false);
  const filter = root.at("select", 2);
  filter.value = "all";
  filter.onchange();
  expect(input.value).toBe("");
});
