import { beforeEach, expect, it, vi } from "vitest";
import {
  editable,
  pending,
  start,
  stories,
  type Interactive,
} from "./folio-selection-fixture";
import {
  first,
  list,
  position,
  read,
  savedBody,
  type Control,
} from "./articles-fixture";
import { installed, type Element } from "./folio-fixture";
import { submitArticleTag, validTagName } from "./article-tag-action";
import { readTagNames } from "./tag-names";

vi.mock("./article-tag-action", () => ({
  submitArticleTag: vi.fn(),
  validTagName: vi.fn(),
}));
vi.mock("./tag-names", () => ({
  readTagNames: vi.fn(),
  refreshTagNames: vi.fn(async () => {}),
}));

const submit = vi.mocked(submitArticleTag);
const names = vi.mocked(readTagNames);
const newTag = "tag:second";
const tag = "tag:first";
const observed = ["membership:y", "membership:x"];
const literal = "<i>Notes</i>";
const back = "← Back to articles";
const save = "Save tag name";
const remove = "Remove tag";
const create = "Create and add";
const data = () => ({
  summaries: stories,
  folders: [],
  organization: {
    order: stories.map((s) => s.id),
    tags: [tag, newTag],
    memberships: [{ item: first.id, tag, observed }],
  },
});
const openPanel = (root: Control) => {
  const panel = root
    .find("details")
    .find((node) => (node as Element).className === "article-tags");
  if (!panel) throw Error("Missing article tags");
  return Object.assign(panel, { open: true });
};
const choose = (panel: Control, value: string) => {
  const select = panel.at("select");
  select.value = value;
  select.onchange();
};
const options = (select: Control) => select.children.map((c) => c.textContent);
const actor = async (snapshot = data()) => {
  const f = await editable();
  await f.button("Cancel").onclick();
  list.mockResolvedValue(snapshot);
  await f.refresh();
  await f.root.at("ol").find("li").at(-1)?.at("button").onclick();
  return { ...f, panel: openPanel(f.root) };
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { onLine: true });
  vi.mocked(validTagName).mockReturnValue(true);
  names.mockResolvedValue(new Map());
  read.mockResolvedValue({ text: savedBody, articleGeneration: 1 });
  submit.mockResolvedValue({ confirmed: true, message: "Tag named." });
});

it("shares verified literal names, ordinals and removal observations with the retained reader and list", async () => {
  const labels = new Map([[tag, literal]]);
  labels.set(newTag, literal);
  names.mockResolvedValue(labels);
  const { panel, root, button, view, refresh } = await actor();
  const titles = [literal + " · Tag 1", literal + " · Tag 2"];
  expect(options(panel.at("select"))).toEqual([...titles, "New tag"]);
  expect(panel.at("li").textContent).toBe(titles[0]);
  const tools = panel.parent?.children.map((c) => (c as Element).className);
  const ordered = [
    "article-find",
    "article-tags",
    "article-trash",
    "article-placement",
  ];
  expect(tools?.filter((name) => ordered.includes(name))).toEqual(ordered);
  const next = data();
  next.organization.memberships = [];
  submit.mockImplementationOnce(async () => {
    list.mockResolvedValue(next);
    await refresh();
    return { confirmed: true, message: "Tag removal saved." };
  });
  await button(remove).onclick();
  const request = submit.mock.calls[0]?.[2];
  expect(request).toMatchObject({
    displayed: {
      id: first.id,
      lifecycle: first.lifecycle,
      generation: 1,
      folder: null,
    },
    choice: { kind: "remove", tag, observed },
  });
  expect(submit.mock.calls[0]?.[1]).toBe(view);
  expect(panel.find("li")).toEqual([]);
  expect(button("Add tag").isConnected).toBe(true);
  expect(position).toHaveBeenCalledOnce();
  await button(back).onclick();
  const filter = root
    .find("select")
    .find((c) => (c as Element).id === "article-tag-filter");
  expect(filter && options(filter)).toEqual([
    "All tags",
    "Untagged",
    ...titles,
  ]);
  expect(request?.current()).toBe(false);
});

it("refreshes a newly named existing tag from the cache without claiming membership", async () => {
  const { panel, button, doc, view } = await actor();
  choose(panel, newTag);
  const input = panel.at("input");
  input.value = literal;
  input.focus();
  vi.mocked(validTagName).mockReturnValueOnce(false);
  await button(save).onclick();
  expect(submit).not.toHaveBeenCalled();
  names.mockResolvedValue(new Map([[newTag, literal]]));
  await button(save).onclick();
  expect(vi.mocked(validTagName)).toHaveBeenCalledWith(view.binding, literal);
  expect(submit.mock.calls[0]?.[2].choice).toEqual({
    kind: "name",
    tag: newTag,
    name: literal,
  });
  expect(doc.activeElement).toBe(panel.at("select"));
  expect(options(panel.at("select"))[1]).toBe(literal + " · Tag 2");
  expect(panel.find("li").map((n) => n.textContent)).toEqual(["Tag 1"]);
  expect(panel.find("p").at(-1)?.textContent).toBe("Tag named.");
});

it("keeps one create alive through the first arriving tag and feed refresh", async () => {
  const empty = data();
  empty.organization.tags = [];
  empty.organization.memberships = [];
  const { root, panel, button, refresh } = await actor(empty);
  const input = panel.at("input");
  input.value = literal;
  const click = button(create).onclick;
  submit.mockImplementationOnce(async (_db, _view, request) => {
    await click();
    expect((button("Move to Trash") as Interactive).disabled).toBe(true);
    list.mockResolvedValue(data());
    names.mockResolvedValue(new Map([[tag, literal]]));
    await refresh();
    expect(request.current()).toBe(true);
    return { confirmed: true, message: "Tag created and named. Tag added." };
  });
  await click();
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[2].choice).toEqual({
    kind: "create",
    name: literal,
  });
  expect(input.value).toBe("");
  expect(panel.at("li").textContent).toBe(literal + " · Tag 1");
  await button(back).onclick();
  expect(
    root.find("option").some((c) => c.textContent === literal + " · Tag 1"),
  ).toBe(true);
});

it("keeps the draft across a poll and reconnect, updates a live membership and retires the editor in Trash", async () => {
  const { panel, refresh, events, doc, button } = await actor();
  const input = panel.at("input");
  input.focus();
  input.value = "draft";
  await refresh();
  expect(doc.activeElement).toBe(input);
  const before = button(remove).onclick;
  vi.stubGlobal("navigator", { onLine: false });
  events.dispatchEvent(new Event("offline"));
  expect(doc.activeElement).toBe(panel.at("summary"));
  await before();
  vi.stubGlobal("navigator", { onLine: true });
  events.dispatchEvent(new Event("online"));
  expect(panel.at("input").value).toBe("draft");
  const next = data();
  next.organization.memberships = [];
  list.mockResolvedValue(next);
  await refresh();
  expect(button("Add tag").isConnected).toBe(true);
  list.mockResolvedValue({
    ...data(),
    summaries: [{ ...first, lifecycle: "Trashed" }],
  });
  await refresh();
  expect(panel.at("li").textContent).toBe("Tag 1");
  expect(panel.find("button")).toEqual([]);
  expect(submit).not.toHaveBeenCalled();
});

it("presents confirmed memberships without a live editor", async () => {
  const { root, show } = installed();
  list.mockResolvedValue(data());
  names.mockResolvedValue(new Map([[tag, literal]]));
  await show();
  await root.at("ol").find("li").at(-1)?.at("button").onclick();
  const panel = openPanel(root);
  expect(panel.at("li").textContent).toBe(literal + " · Tag 1");
  expect(panel.find("button")).toEqual([]);
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  "account",
  "sign out",
  "offline",
  "folder",
  "archive",
  "generation",
  "return",
  "check failed",
  "detached",
])("retires an in-flight submission after %s", async (reason) => {
  const { root, current, button, view, refresh, events } = await actor();
  const click = button(remove).onclick;
  let finish!: () => void;
  submit.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => {
        resolve({ confirmed: true, message: "old result" });
      };
    }),
  );
  const saving = click();
  const guard = submit.mock.calls[0]?.[2].current;
  expect(guard?.()).toBe(true);
  if (reason === "account") view.binding.remote.account = "other";
  if (reason === "sign out") current.mockReturnValue(false);
  if (reason === "offline") {
    vi.stubGlobal("navigator", { onLine: false });
    events.dispatchEvent(new Event("offline"));
    vi.stubGlobal("navigator", { onLine: true });
    events.dispatchEvent(new Event("online"));
  }
  if (reason === "folder")
    list.mockResolvedValue({
      ...data(),
      summaries: [{ ...first, folder: "new" }],
    });
  if (reason === "archive")
    list.mockResolvedValue({
      ...data(),
      summaries: [{ ...first, lifecycle: "Archived" }],
    });
  if (reason === "generation")
    list.mockResolvedValue({
      ...data(),
      summaries: [{ ...first, generation: 2 }],
    });
  if (reason === "return") await button(back).onclick();
  if (reason === "check failed") list.mockRejectedValueOnce(Error("secret"));
  if (reason === "detached") root.replaceChildren();
  await refresh();
  expect(guard?.()).toBe(false);
  finish();
  await saving;
  await click();
  expect(submit).toHaveBeenCalledOnce();
  expect(root.find("p").map((n) => n.textContent)).not.toContain("old result");
});

it("suspends tag edits for pending single and group moves and an unreadable queue", async () => {
  const { panel, refresh, button } = await actor();
  const base = {
    target: "Archived" as const,
    operation: "private",
    bytes: Uint8Array.of(1),
    sequence: 1,
  };
  pending.mockResolvedValue({ ...base, item: first.id });
  await refresh();
  expect(button("Retry archive").isConnected).toBe(true);
  expect(panel.find("button")).toEqual([]);
  pending.mockResolvedValue({ ...base, items: [first.id, "other"] });
  await refresh();
  expect(panel.find("button")).toEqual([]);
  pending.mockRejectedValueOnce(Error("secret"));
  await refresh();
  expect(panel.find("button")).toEqual([]);
  pending.mockResolvedValue(undefined);
  await refresh();
  expect(button(remove).isConnected).toBe(true);
  await button(back).onclick();
  expect((button(start) as Interactive).disabled).toBe(false);
});
