import { beforeEach, expect, it, vi } from "vitest";
import { deliverOrder } from "./order-delivery";
import {
  editable,
  pending,
  start,
  stories,
  deliver,
} from "./folio-selection-fixture";
import { list, read, savedBody, search } from "./articles-fixture";
import { submitArticleTag } from "./article-tag-action";
import type { Element } from "./folio-fixture";

vi.mock("./order-delivery", () => ({ deliverOrder: vi.fn() }));
vi.mock("./article-tag-action", () => ({
  submitArticleTag: vi.fn(),
  validTagName: () => true,
}));
const send = vi.mocked(deliverOrder);
const retry = "Retry order change";
const saved = {
  items: ["item:secret", "item:hidden"],
  expected: ["item:hidden", "item:secret"],
  operation: "operation:private",
  sequence: 2,
  bytes: Uint8Array.of(1),
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { onLine: true });
  pending.mockResolvedValue(saved);
  send.mockResolvedValue("Accepted");
});

const navigate = async ({
  root,
  events,
  button,
  refresh,
}: Pick<
  Awaited<ReturnType<typeof editable>>,
  "root" | "events" | "button" | "refresh"
>) => {
  const data = {
    summaries: stories,
    folders: [],
    organization: {
      tags: ["t"],
      memberships: [],
      order: stories.map((s) => s.id),
    },
  };
  list.mockResolvedValue(data);
  await refresh();
  const old = button(retry).onclick;
  const order = root.at("select");
  order.value = "manual";
  order.onchange();
  const tag = root
    .find("select")
    .find((n) => (n as Element).id === "article-tag-filter");
  if (!tag) throw Error("No tag");
  tag.value = "t";
  tag.onchange();
  search.mockResolvedValue({ ...data, matches: [] });
  root.at("input").value = "none";
  await root.at("form").onsubmit({ preventDefault() {} });
  const stale = button(retry).onclick;
  location.hash = "#library-settings";
  events.dispatchEvent(new Event("hashchange"));
  await old();
  await stale();
};

it("keeps the exact operation accessible through a new sort, tag, empty search and Settings", async () => {
  const { root, events, control, button, refresh, doc } = await editable();
  await navigate({ root, events, button, refresh });
  expect(send).not.toHaveBeenCalled();
  expect(control(start).disabled).toBe(true);
  const trigger = button(retry);
  const status = trigger.parent?.at("span");
  expect(status?.setAttribute).toHaveBeenCalledWith("role", "status");
  expect(status?.textContent).toMatch(/order.*confirmation/u);
  expect(status?.textContent).not.toMatch(/item:|private/u);
  trigger.focus();
  const click = trigger.onclick;
  pending.mockResolvedValue(undefined);
  const saving = click();
  expect(control(retry).disabled).toBe(true);
  await click();
  await saving;
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[2]).toEqual({
    items: saved.items,
    expected: saved.expected,
    retryOperation: saved.operation,
  });
  expect(doc.activeElement).toBe(status);
  expect(status?.textContent).toContain("saved");
  expect(trigger.isConnected).toBe(false);
  expect(control(start).disabled).toBe(true);
  await button("Clear search").onclick();
  location.hash = "";
  events.dispatchEvent(new Event("hashchange"));
  await button("Archive").onclick();
  expect(control(start).disabled).toBe(false);
});

it("keeps the current pending order out of reader filing and tag controls", async () => {
  const { story, root, control, button } = await editable();
  read.mockResolvedValue({ text: savedBody, articleGeneration: 1 });
  await story().onclick({});
  expect(control("Move to Trash").disabled).toBe(true);
  const placement = root
    .find("div")
    .find((node) => (node as Element).className === "article-placement");
  expect(placement?.hidden).toBe(true);
  expect(root.find("p").some((n) => n.textContent.includes(retry))).toBe(true);
  expect(root.find("div").some((n) => n.textContent.includes(retry))).toBe(
    true,
  );
  await button("← Back to articles").onclick();
  expect(button(retry).isConnected).toBe(true);
  expect(deliver).not.toHaveBeenCalled();
  expect(submitArticleTag).not.toHaveBeenCalled();
});

it("disables unavailable and offline attempts, invalidates old listeners and resolves stale feedback", async () => {
  const { root, button, control, refresh, events, doc, removed } =
    await editable();
  const discarded = vi.spyOn(events, "removeEventListener");
  const stale = button(retry).onclick;
  vi.stubGlobal("navigator", { onLine: false });
  events.dispatchEvent(new Event("offline"));
  expect(control(retry).disabled).toBe(true);
  vi.stubGlobal("navigator", { onLine: true });
  events.dispatchEvent(new Event("online"));
  await stale();
  expect(send).not.toHaveBeenCalled();
  send.mockRejectedValueOnce(Error("secret"));
  await button(retry).onclick();
  expect(control(retry).disabled).toBe(false);
  expect(doc.activeElement?.textContent).not.toContain("secret");
  button(retry).focus();
  pending.mockResolvedValue(undefined);
  await refresh();
  expect(doc.activeElement?.textContent).toContain("cleared");
  expect(control(start).disabled).toBe(false);
  pending.mockResolvedValue(saved);
  await refresh();
  const click = button(retry).onclick;
  pending.mockRejectedValue(Error("unknown"));
  await refresh();
  await click();
  expect(control(start).disabled).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  root.replaceChildren();
  removed();
  expect(discarded).toHaveBeenCalledWith("offline", expect.any(Function));
});

it("replaces work without applying the previous retry or its status", async () => {
  const { button, refresh, root } = await editable();
  const old = button(retry);
  const stale = old.onclick;
  pending.mockResolvedValue({ ...saved, operation: "replacement" });
  await refresh();
  await stale();
  expect(send).not.toHaveBeenCalled();
  const saving = button(retry).onclick();
  const guard = send.mock.calls[0]?.[1].check;
  expect(guard).not.toThrow();
  await button("Unread").onclick();
  expect(guard).toThrow();
  await saving;
  expect(root.find("span").some((n) => n.textContent.includes("saved"))).toBe(
    false,
  );
});

it("blocks naming while an order leads the queue, then restores the folder editor", async () => {
  const { button, refresh, root } = await editable();
  await button("Folders").onclick();
  const form = root
    .find("form")
    .find((n) => (n as Element).className === "folder-name-form");
  expect(form?.hidden).toBe(true);
  expect(button(retry).isConnected).toBe(true);
  pending.mockResolvedValue(undefined);
  await refresh();
  await vi.waitFor(() => {
    expect(form?.hidden).toBe(false);
  });
});

it("keeps an earlier failed retry out of the next pending operation", async () => {
  const { button } = await editable();
  pending.mockResolvedValue({ ...saved, operation: "replacement" });
  send.mockRejectedValueOnce(Error("lost"));
  await button(retry).onclick();
  expect(button(retry).parent?.at("span").textContent).not.toMatch(
    /Could not|Saving/u,
  );
});
