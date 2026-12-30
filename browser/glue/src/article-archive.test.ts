import { expect, it } from "vitest";
import {
  type Control,
  first,
  list,
  librarySnapshot,
  read,
  savedBody,
  search,
  second,
  setup,
} from "./articles-fixture";

const archived = { ...first, lifecycle: "Archived" as const };
const twoConfirmed = "2 confirmed articles.";
const oneInbox = "1 article in Inbox.";
const choose = (select: Control, value: string) => {
  select.value = value;
  select.onchange();
};
const submit = (root: Control, query: string) => {
  root.at("input").value = query;
  return root.at("form").onsubmit({ preventDefault() {} });
};
const snapshot = {
  summaries: [archived, second],
  folders: [],
  matches: [first.id, second.id],
};

it("retains archived IDs, counts every confirmed article, and combines lifecycle with search and ordering", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second]));
  const refresh = await show();
  const [row, other] = root.find("li") as [Control, Control];
  const input = root.at("input");
  const order = root.at("select");
  const filter = root.at("select", 1);
  expect(filter.value).toBe("inbox");
  expect(filter.parent?.hidden).toBe(true);
  Object.assign(document, { activeElement: row.at("button") });
  list.mockResolvedValueOnce(librarySnapshot([archived, second]));
  await refresh();
  expect(root.find("li")).toEqual([row, other]);
  expect(row.hidden).toBe(true);
  expect(other.hidden).toBe(false);
  expect(input.focus).toHaveBeenCalledOnce();
  expect(filter.parent?.hidden).toBe(false);
  expect(root.at("p", 2).textContent).toBe(twoConfirmed);
  expect(root.at("p").textContent).toBe(oneInbox);

  choose(filter, "archive");
  expect(row.hidden).toBe(false);
  expect(other.hidden).toBe(true);
  expect(root.at("p").textContent).toBe("1 article in Archive.");
  search.mockResolvedValueOnce(snapshot);
  await submit(root, "saved");
  expect(root.at("p").textContent).toBe("1 matching article in Archive.");
  choose(filter, "all");
  expect(row.hidden).toBe(false);
  expect(other.hidden).toBe(false);
  expect(root.at("p").textContent).toBe(
    "2 matching articles in Inbox and Archive.",
  );
  choose(order, "recent");
  expect(root.find("li")).toEqual([other, row]);
  list.mockResolvedValueOnce(librarySnapshot([archived, second]));
  await root.at("button", 1).onclick();
  expect(root.at("p").textContent).toBe("2 articles in Inbox and Archive.");
  expect(root.at("p", 2).textContent).toBe(twoConfirmed);
});

it("keeps the open body and row identity through archive and restore, then uses visible Back focus", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first]));
  const refresh = await show();
  const row = root.at("li");
  const button = row.at("button");
  const input = root.at("input");
  read.mockResolvedValueOnce({ text: savedBody });
  await button.onclick();
  const heading = root.at("h2");
  const body = root.at("div", 2);
  const marker = root.at("small", 1);
  expect(marker.hidden).toBe(true);
  list.mockResolvedValueOnce(librarySnapshot([archived]));
  await refresh();
  expect(root.at("h2")).toBe(heading);
  expect(root.at("div", 2)).toBe(body);
  expect(marker.hidden).toBe(false);
  expect(marker.textContent).toBe("Archived");
  await root.at("button").onclick();
  expect(row.hidden).toBe(true);
  expect(input.focus).toHaveBeenCalledOnce();
  const filter = root.at("select", 1);
  choose(filter, "archive");
  read.mockResolvedValueOnce({ text: savedBody });
  await button.onclick();
  const restoredMarker = root.at("small", 1);
  const restoredBody = root.at("div", 2);
  list.mockResolvedValueOnce(librarySnapshot([first]));
  await refresh();
  expect(restoredMarker.hidden).toBe(true);
  expect(root.at("div", 2)).toBe(restoredBody);
  await root.at("button").onclick();
  expect(root.at("li")).toBe(row);
  expect(row.hidden).toBe(true);
  expect(input.focus).toHaveBeenCalledTimes(2);
  expect(filter.parent?.hidden).toBe(false);
  expect(root.at("p").textContent).toBe("0 articles in Archive.");
  choose(filter, "inbox");
  expect(row.hidden).toBe(false);
  expect(filter.parent?.hidden).toBe(true);
});

it("does not roll back a verified lifecycle when an older refresh completes after search", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second]));
  const refresh = await show();
  let answer!: (value: ReturnType<typeof librarySnapshot>) => void;
  list.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  const old = refresh();
  search.mockResolvedValueOnce(snapshot);
  await submit(root, "saved");
  expect(root.at("li").hidden).toBe(true);
  answer(librarySnapshot([first, second]));
  await old;
  expect(root.at("li").hidden).toBe(true);
  expect(root.at("p").textContent).toBe("1 matching article in Inbox.");
  choose(root.at("select", 1), "archive");
  expect(root.at("li").hidden).toBe(false);
  expect(root.at("li", 1).hidden).toBe(true);
});

it("moves focus to search when restoring the last archived article hides the Inbox filter", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([archived]));
  const refresh = await show();
  const filter = root.at("select", 1);
  const row = root.at("li");
  Object.assign(document, { activeElement: filter });
  expect(filter.parent?.hidden).toBe(false);
  list.mockResolvedValueOnce(librarySnapshot([first]));
  await refresh();
  expect(filter.parent?.hidden).toBe(true);
  expect(root.at("input").focus).toHaveBeenCalledOnce();
  expect(root.at("li")).toBe(row);
  expect(row.hidden).toBe(false);
  expect(root.at("p").textContent).toBe("");
});

it.each(["clear", "empty submit"] as const)(
  "loads a fresh unfiltered snapshot when %s supersedes the initial read",
  async (action) => {
    const { root, show } = setup();
    let answer!: (value: ReturnType<typeof librarySnapshot>) => void;
    list.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const initial = show();
    list.mockResolvedValueOnce(librarySnapshot([archived, second]));
    await (action === "clear"
      ? root.at("button", 1).onclick()
      : submit(root, " "));
    expect(list).toHaveBeenCalledTimes(2);
    expect(root.find("li").map((row) => row.hidden)).toEqual([true, false]);
    expect(root.at("p").textContent).toBe(oneInbox);
    answer(librarySnapshot([first]));
    await initial;
    expect(root.find("li").map((row) => row.hidden)).toEqual([true, false]);
    expect(root.at("p", 2).textContent).toBe(twoConfirmed);
  },
);

it("reconciles newly confirmed Archive state when Clear supersedes a deferred search refresh", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second]));
  const refresh = await show();
  const oldSnapshot = {
    ...librarySnapshot([first, second]),
    matches: [first.id],
  };
  search.mockResolvedValueOnce(oldSnapshot);
  await submit(root, "saved");
  let answer!: (value: typeof oldSnapshot) => void;
  search.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  const pending = refresh();
  list.mockResolvedValueOnce(librarySnapshot([archived, second]));
  await root.at("button", 1).onclick();
  expect(root.find("li").map((row) => row.hidden)).toEqual([true, false]);
  expect(root.at("p").textContent).toBe(oneInbox);
  answer(oldSnapshot);
  await pending;
  expect(root.find("li").map((row) => row.hidden)).toEqual([true, false]);
  expect(root.at("p").textContent).toBe(oneInbox);
});
