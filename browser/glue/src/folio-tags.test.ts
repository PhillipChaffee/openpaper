import { beforeEach, expect, it, vi } from "vitest";
import {
  all,
  confirmTrash,
  deliver,
  editable,
  start,
  stories,
  folder,
  archiveName,
  trash,
} from "./folio-selection-fixture";
import {
  first,
  list,
  search,
  second,
  untitled,
  type Control,
} from "./articles-fixture";
import { type Element, installed } from "./folio-fixture";
import { readTagNames, refreshTagNames } from "./tag-names";

vi.mock("./tag-names", () => ({
  readTagNames: vi.fn(),
  refreshTagNames: vi.fn(),
}));
const readNames = vi.mocked(readTagNames);
const lookup = vi.mocked(refreshTagNames);
/** Hold a synthetic cache or service response until the test advances the reader.
 * @returns The pending response and a deterministic release callback.
 */
function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const ids = ["tag:a", "tag:b", "tag:c"];
const summaries = [
  first,
  { ...second, lifecycle: "Archived" as const },
  untitled,
];
const feed = summaries.map(({ id }) => id);
const membership = (item: string, tag: string) => ({
  item,
  tag,
  observed: ["membership:x"],
});
const snapshot = () => ({
  summaries,
  folders: [],
  organization: {
    order: [second.id, untitled.id, first.id],
    tags: ids,
    memberships: [
      membership(first.id, "tag:a"),
      membership(first.id, "tag:b"),
      membership(second.id, "tag:b"),
    ],
  },
});
const choose = (select: Control, value: string) => {
  select.value = value;
  select.onchange();
};
const picker = (root: Control) => {
  const select = root
    .find("select")
    .find((s) => (s as Element).id === "article-tag-filter");
  if (!select) throw Error("Missing verified tag selector");
  return select;
};
const options = (select: Control) => select.children.map((c) => c.textContent);
const ordinals = (root: Control) =>
  root
    .at("ol")
    .find("li")
    .filter((row) => !row.hidden)
    .map((row) => row.at("span").textContent);
const submit = (root: Control) => {
  root.at("input").value = "literal";
  return root.at("form").onsubmit({ preventDefault() {} });
};
beforeEach(() => {
  vi.resetAllMocks();
  readNames.mockResolvedValue(new Map());
  lookup.mockResolvedValue(undefined);
});

it("reorders stable recorded rows manually across downloads with and without organization", async () => {
  const { root, show, doc } = installed();
  const data = snapshot();
  data.organization.tags = [];
  data.organization.memberships = [];
  list.mockResolvedValue(data);
  const refresh = await show();
  const sort = root.at("select");
  expect(options(sort)).toContain("Manual");
  expect(sort.value).toBe("recent");
  choose(sort, "manual");
  const row = root.at("ol").at("li", 1);
  doc.activeElement = row.at("button");
  expect(ordinals(root)).toEqual(["03", "01"]);
  list.mockResolvedValue({
    ...data,
    organization: { ...data.organization, order: [...feed].reverse() },
  });
  await refresh();
  expect(root.at("ol").at("li")).toBe(row);
  expect(row.at("button").focus).toHaveBeenCalled();
  list.mockResolvedValue({ summaries, folders: [] });
  await refresh();
  expect(ordinals(root)).toEqual(["01", "03"]);
  expect(readNames).not.toHaveBeenCalled();
});

it("composes multiple memberships, empty tags, untagged, lifecycle and worker results", async () => {
  const { root, show, button } = installed();
  const data = snapshot();
  list.mockResolvedValue(data);
  await show();
  const tag = picker(root);
  expect(options(tag)).toEqual([
    "All tags",
    "Untagged",
    "Tag 1",
    "Tag 2",
    "Tag 3",
  ]);
  choose(tag, "untagged");
  expect(ordinals(root)).toEqual(["03"]);
  choose(tag, "tag:c");
  expect(ordinals(root)).toEqual([]);
  choose(tag, "tag:b");
  expect(ordinals(root)).toEqual(["01"]);
  await button("Unread").onclick();
  expect(tag.value).toBe("tag:b");
  await button("Archive").onclick();
  expect(tag.value).toBe("all");
  choose(tag, "tag:b");
  expect(ordinals(root)).toEqual(["02"]);
  search.mockResolvedValue({ ...data, matches: [first.id] });
  await submit(root);
  expect(root.at("p").textContent).toBe(
    "No matching offline articles in Archive, Tag 2.",
  );
  search.mockResolvedValue({
    ...data,
    organization: { ...data.organization, tags: [...ids, "tag:d"] },
    matches: [],
  });
  await submit(root);
  expect(options(tag)).toContain("Tag 4");
  expect(tag.value).toBe("tag:b");
  expect(ordinals(root)).toEqual([]);
});

it("reads cached literal duplicate names while anonymous and preserves the chosen identity", async () => {
  const { root, show } = installed();
  const local = held<ReadonlyMap<string, string>>();
  readNames.mockReturnValueOnce(local.promise);
  list.mockResolvedValue(snapshot());
  await show();
  const tag = picker(root);
  choose(tag, "tag:b");
  local.resolve(
    new Map([
      ["tag:a", "<b>Art</b>"],
      ["tag:b", "<b>Art</b>"],
    ]),
  );
  await vi.waitFor(() => {
    expect(options(tag)).toContain("<b>Art</b> · Tag 1");
  });
  expect(root.at("p").textContent).toContain("<b>Art</b> · Tag 2");
  expect(tag.value).toBe("tag:b");
  expect(lookup).not.toHaveBeenCalled();
  search.mockResolvedValue({ ...snapshot(), matches: [] });
  await submit(root);
  expect(readNames).toHaveBeenCalledTimes(1);
});

it("invalidates confirmations after filter, membership or manual order changes with identical shown rows", async () => {
  const { root, refresh, control, button } = await editable();
  const data = { ...snapshot(), summaries: stories, folders: [folder] };
  data.organization.order = stories.map(({ id }) => id);
  list.mockResolvedValue(data);
  await refresh();
  const tag = picker(root);
  choose(tag, "tag:a");
  for (const change of [
    async () => {
      choose(tag, "tag:b");
      await Promise.resolve();
    },
    () => {
      data.organization.memberships = [membership(first.id, "tag:b")];
      return refresh();
    },
    () => {
      data.organization.order = [...data.organization.order].reverse();
      return refresh();
    },
  ]) {
    await button(start).onclick();
    await button(all).onclick();
    await button(trash).onclick();
    const stale = control(confirmTrash).onclick;
    await change();
    expect(button(start).hidden).toBe(false);
    await stale();
    expect(deliver).not.toHaveBeenCalled();
  }
});

it("reads local names offline and excludes a superseded live response", async () => {
  const { root, refresh, current } = await editable();
  vi.stubGlobal("navigator", { onLine: false });
  const data = snapshot();
  list.mockResolvedValue(data);
  readNames.mockResolvedValue(new Map([["tag:a", "Local"]]));
  await refresh();
  const tag = picker(root);
  await vi.waitFor(() => {
    expect(options(tag)).toContain("Local · Tag 1");
  });
  expect(lookup).not.toHaveBeenCalled();
  vi.stubGlobal("navigator", { onLine: true });
  const remote = held<undefined>();
  lookup.mockReturnValueOnce(remote.promise);
  await refresh();
  await vi.waitFor(() => {
    expect(lookup).toHaveBeenCalledOnce();
  });
  const reads = readNames.mock.calls.length;
  const labels = options(tag);
  current.mockReturnValue(false);
  readNames.mockResolvedValue(new Map([["tag:b", "Stale"]]));
  remote.resolve(undefined);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(readNames).toHaveBeenCalledTimes(reads);
  expect(options(tag)).toEqual(labels);
});

it("submits only tagged, shown IDs in verified manual order after an unchanged poll", async () => {
  const { root, refresh, button, control } = await editable();
  const data = { ...snapshot(), summaries: stories, folders: [folder] };
  data.organization.order = [first.id, untitled.id, "archived", second.id];
  data.organization.memberships = [
    membership(second.id, "tag:a"),
    membership(first.id, "tag:a"),
    membership("archived", "tag:a"),
  ];
  list.mockResolvedValue(data);
  await refresh();
  choose(root.at("select"), "manual");
  choose(picker(root), "tag:a");
  await button(start).onclick();
  await button(all).onclick();
  const polling = refresh();
  expect(control(archiveName).disabled).toBe(true);
  await polling;
  await control(archiveName).onclick();
  expect(deliver.mock.calls[0]?.[2].items).toEqual([first.id, second.id]);
});

it("retries unavailable names on download, requests only missing IDs and paints the saved response", async () => {
  const { root, refresh } = await editable();
  vi.stubGlobal("navigator", { onLine: true });
  const data = snapshot();
  list.mockResolvedValue(data);
  readNames.mockRejectedValueOnce(Error("corrupt cache"));
  await refresh();
  const tag = picker(root);
  choose(tag, "tag:b");
  expect(
    root
      .find("p")
      .map((p) => p.textContent)
      .join(" "),
  ).toContain("Tag 2");
  const partial = new Map([["tag:a", "Local"]]);
  readNames.mockResolvedValue(partial);
  lookup.mockRejectedValueOnce(Error("endpoint unavailable"));
  await refresh();
  expect(lookup.mock.calls[0]?.[2]).toEqual(["tag:b", "tag:c"]);
  readNames
    .mockResolvedValueOnce(partial)
    .mockResolvedValue(new Map([...partial, ["tag:b", "Remote"]]));
  await refresh();
  await vi.waitFor(() => {
    expect(
      root
        .find("p")
        .map((p) => p.textContent)
        .join(" "),
    ).toContain("Remote · Tag 2");
  });
  expect(tag.value).toBe("tag:b");
});
