import { expect, it, vi } from "vitest";
import {
  first,
  list,
  librarySnapshot,
  read,
  savedBody,
  search,
  second,
  setup,
  titleOrder,
  untitled,
} from "./articles-fixture";

it.each([true, false])(
  "brings the article into view only if the heading still owns focus (%s)",
  async (keepFocus) => {
    const { root, show } = setup();
    list.mockResolvedValueOnce(librarySnapshot([first]));
    await show();
    read.mockResolvedValueOnce({ text: savedBody });
    const opening = root.at("li").at("button").onclick();
    Object.assign(document, {
      activeElement: keepFocus ? root.at("h2") : root.at("button"),
    });
    await opening;
    const scroll = root.at("div").scrollIntoView;
    expect(scroll.mock.calls).toEqual(keepFocus ? [[{ block: "start" }]] : []);
  },
);

it("orders existing rows, counts the library, and places new search summaries in the active order", async () => {
  const { root, show } = setup();
  list.mockResolvedValueOnce(librarySnapshot([first, second, untitled]));
  const refresh = await show();
  const original = root.find("li");
  const select = root.at("select");
  const count = root.at("p", 2);
  expect(count.textContent).toBe("3 confirmed articles.");
  expect(root.at("small").textContent).toBe("Row numbers show recorded order.");
  const focused = root.at("li").at("button");
  Object.assign(document, { activeElement: focused });
  select.value = "recent";
  select.onchange();
  expect(root.find("li")).toEqual([...original].reverse());
  expect(root.at("span").textContent).toBe("03");
  expect(focused.focus).toHaveBeenCalledOnce();
  select.value = "title";
  titleOrder.mockReturnValueOnce(Uint32Array.of(0, 1, 2));
  select.onchange();
  expect(root.find("li")).toEqual(original);
  const added = { ...untitled, id: "added", title: "Alpha" };
  titleOrder.mockReturnValue(Uint32Array.of(3, 0, 1, 2));
  const form = root.at("form");
  root.at("input").value = "alpha";
  search.mockResolvedValueOnce({
    summaries: [first, second, untitled, added],
    folders: [],
    matches: [added.id],
  });
  await form.onsubmit({ preventDefault: vi.fn() });
  expect(root.find("li").slice(1)).toEqual(original);
  expect(root.at("li").at("strong").textContent).toBe("Alpha");
  expect(original.every((row) => row.hidden)).toBe(true);
  expect(count.textContent).toBe("4 confirmed articles.");
  expect(root.at("p").textContent).toBe("1 matching article.");
  search.mockResolvedValueOnce({
    summaries: [first, second, untitled, added],
    folders: [],
    matches: [added.id],
  });
  await refresh();
  expect(root.find("li").slice(1)).toEqual(original);
  select.value = "recorded";
  select.onchange();
  expect(root.find("li").slice(0, 3)).toEqual(original);
});
