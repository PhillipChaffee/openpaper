import { expect, it } from "vitest";
import {
  type Control,
  first,
  list,
  read,
  savedBody,
  search,
  second,
  setup,
} from "./articles-fixture";

const archived = { ...first, lifecycle: "Archived" as const };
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
  matches: [first.id, second.id],
};

it("retains archived IDs, counts every confirmed article, and combines lifecycle with search and ordering", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first, second]);
  const refresh = await show();
  const [row, other] = root.find("li") as [Control, Control];
  const input = root.at("input");
  const order = root.at("select");
  const filter = root.at("select", 1);
  expect(filter.value).toBe("inbox");
  expect(filter.parent?.hidden).toBe(true);
  Object.assign(document, { activeElement: row.at("button") });
  list.mockResolvedValueOnce([archived, second]);
  await refresh();
  expect(root.find("li")).toEqual([row, other]);
  expect(row.hidden).toBe(true);
  expect(other.hidden).toBe(false);
  expect(input.focus).toHaveBeenCalledOnce();
  expect(filter.parent?.hidden).toBe(false);
  expect(root.at("p", 2).textContent).toBe("2 confirmed articles.");
  expect(root.at("p").textContent).toBe("1 article in Inbox.");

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
  await root.at("button", 1).onclick();
  expect(root.at("p").textContent).toBe("2 articles in Inbox and Archive.");
  expect(root.at("p", 2).textContent).toBe("2 confirmed articles.");
});

it("keeps the open body and row identity through archive and restore, then uses visible Back focus", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([first]);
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
  list.mockResolvedValueOnce([archived]);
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
  list.mockResolvedValueOnce([first]);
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
  list.mockResolvedValueOnce([first, second]);
  const refresh = await show();
  let answer!: (value: (typeof first | typeof second)[]) => void;
  list.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  const old = refresh();
  search.mockResolvedValueOnce(snapshot);
  await submit(root, "saved");
  expect(root.at("li").hidden).toBe(true);
  answer([first, second]);
  await old;
  expect(root.at("li").hidden).toBe(true);
  expect(root.at("p").textContent).toBe("1 matching article in Inbox.");
  choose(root.at("select", 1), "archive");
  expect(root.at("li").hidden).toBe(false);
  expect(root.at("li", 1).hidden).toBe(true);
});

it("moves focus to search when restoring the last archived article hides the Inbox filter", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce([archived]);
  const refresh = await show();
  const filter = root.at("select", 1);
  const row = root.at("li");
  Object.assign(document, { activeElement: filter });
  expect(filter.parent?.hidden).toBe(false);
  list.mockResolvedValueOnce([first]);
  await refresh();
  expect(filter.parent?.hidden).toBe(true);
  expect(root.at("input").focus).toHaveBeenCalledOnce();
  expect(root.at("li")).toBe(row);
  expect(row.hidden).toBe(false);
  expect(root.at("p").textContent).toBe("");
});
