import { beforeEach, expect, it, vi } from "vitest";
import { submitArticleTag } from "./article-tag-action";
import { editable, pending, start, stories } from "./folio-selection-fixture";
import { first, list, read, savedBody } from "./articles-fixture";

vi.mock("./article-tag-action", () => ({
  submitArticleTag: vi.fn(),
  validTagName: vi.fn(),
}));
const submit = vi.mocked(submitArticleTag);
const removed = "Tag removal saved.";
const retry = "Retry tag change";
const tag = "tag:private";
const original = {
  operation: "operation:private",
  sequence: 2,
  command: {
    command: "RemoveTag",
    tag,
    item: first.id,
    observed: ["membership:old"],
  },
  bytes: Uint8Array.of(1),
} as const;
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { onLine: true });
  pending.mockResolvedValue(original);
  submit.mockResolvedValue({ confirmed: true, message: removed });
});

it("recovers an exact removal on an empty shelf with a changed membership and returns focus to feedback", async () => {
  const { button, refresh, control, doc } = await editable();
  list.mockResolvedValue({
    summaries: stories.map((s) => ({ ...s, lifecycle: "Archived" as const })),
    folders: [],
    organization: {
      order: [first.id],
      tags: [tag],
      memberships: [{ item: first.id, tag, observed: ["membership:other"] }],
    },
  });
  await refresh();
  const trigger = button(retry);
  expect(trigger.parent?.at("span").textContent).toContain("Remove");
  expect(trigger.parent?.at("span").textContent).toContain("Tag 1");
  expect(trigger.parent?.at("span").textContent).toContain(first.title);
  expect(control(start).disabled).toBe(true);
  trigger.focus();
  pending.mockResolvedValue(undefined);
  const click = trigger.onclick;
  const saving = click();
  await click();
  await saving;
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[2].choice).toEqual({
    kind: "retry",
    pending: original,
  });
  expect(trigger.isConnected).toBe(false);
  expect(doc.activeElement?.textContent).toBe(removed);
  expect(control(start).disabled).toBe(true);
  await button("Archive").onclick();
  expect(control(start).disabled).toBe(false);
});

it("recovers a creation without a title or any articles and never submits for a passive visit", async () => {
  pending.mockResolvedValue({
    ...original,
    command: { command: "CreateTag", tag },
  });
  const { refresh, button, events, control } = await editable();
  list.mockResolvedValue({ summaries: [], folders: [] });
  await refresh();
  await button("Notes").onclick();
  await button("Archive").onclick();
  events.dispatchEvent(new Event("hashchange"));
  const message = button(retry).parent?.at("span").textContent;
  expect(message).toContain("Create");
  expect(message).not.toContain("private");
  vi.stubGlobal("navigator", { onLine: false });
  events.dispatchEvent(new Event("offline"));
  expect(control(retry).disabled).toBe(true);
  await button(retry).onclick();
  expect(submit).not.toHaveBeenCalled();
});

it("blocks filing while directing the reader back to the list", async () => {
  const { story, button, root, control } = await editable();
  read.mockResolvedValue({ text: savedBody, articleGeneration: 1 });
  await story().onclick({});
  expect(control("Move to Trash").disabled).toBe(true);
  expect(
    root.find("p").some((n) => n.textContent.includes("Retry tag change")),
  ).toBe(true);
  await button("← Back to articles").onclick();
  expect(button(retry).isConnected).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it("retires the presentation on replacement and on navigation during retry", async () => {
  const { button, refresh, root } = await editable();
  const old = button(retry);
  const stale = old.onclick;
  pending.mockResolvedValue({
    ...original,
    operation: "other",
    command: {
      command: "AddTag",
      tag,
      item: first.id,
      membership: "membership:new",
    },
  });
  await refresh();
  expect(old.isConnected).toBe(false);
  await stale();
  expect(submit).not.toHaveBeenCalled();
  const saving = button(retry).onclick();
  const guard = submit.mock.calls[0]?.[2].current;
  expect(guard?.()).toBe(true);
  await button("Unread").onclick();
  expect(guard?.()).toBe(false);
  await saving;
  expect(root.find("span").map((n) => n.textContent)).not.toContain(removed);
});

it("keeps a pending retry available after failure and restores selection after another client resolves it", async () => {
  const { button, refresh, control, doc } = await editable();
  submit.mockRejectedValueOnce(Error("secret"));
  button(retry).focus();
  await button(retry).onclick();
  expect(button(retry).isConnected).toBe(true);
  expect(button(retry).parent?.at("span").textContent).not.toContain("secret");
  button(retry).focus();
  pending.mockResolvedValue(undefined);
  await refresh();
  expect(control(start).disabled).toBe(false);
  expect(doc.activeElement?.isConnected).toBe(true);
  expect(doc.activeElement?.textContent).toBe(
    "The pending tag change cleared.",
  );
});

it("does not guess the pending command after a corrupt read or failed article lookup", async () => {
  const { refresh, button, control, root } = await editable();
  const stale = button(retry).onclick;
  pending.mockRejectedValueOnce(Error("secret"));
  list.mockRejectedValueOnce(Error("secret"));
  await refresh();
  expect(root.find("button").some((c) => c.textContent === retry)).toBe(false);
  expect(control(start).disabled).toBe(true);
  await stale();
  list.mockRejectedValueOnce(Error("secret"));
  await refresh();
  expect(button(retry).isConnected).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it("retires the original retry on Settings navigation and permits a fresh visible click with the fragment intact", async () => {
  const { button, events, root } = await editable();
  const stale = button(retry).onclick;
  location.hash = "#library-settings";
  events.dispatchEvent(new Event("hashchange"));
  await stale();
  expect(submit).not.toHaveBeenCalled();
  root.at("select").onchange();
  await button(retry).onclick();
  expect(submit.mock.calls[0]?.[2].choice).toEqual({
    kind: "retry",
    pending: original,
  });
});
