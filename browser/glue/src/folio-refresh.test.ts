import { expect, it } from "vitest";
import { first, second, librarySnapshot, list } from "./articles-fixture";
import { installed } from "./folio-fixture";

it("selects the first arriving folder without moving focus and respects a later All folders choice", async () => {
  const { root, show, visibility, button, scrollTo } = installed();
  list.mockResolvedValue(librarySnapshot([first]));
  const refresh = await show();
  await button("Folders").onclick();
  expect(visibility()).toEqual([false]);
  const picker = root.at("select", 2);
  const articles = [first, { ...second, folder: "f" }];
  list.mockResolvedValue(librarySnapshot(articles, ["f"]));
  await refresh();
  expect(picker.value).toBe("f");
  expect(visibility()).toEqual([true, false]);
  expect(root.at("p", 1).textContent).toBe("");
  picker.value = "all";
  picker.onchange();
  list.mockResolvedValue(librarySnapshot(articles, ["f", "g"]));
  await refresh();
  expect(picker.value).toBe("all");
  expect(visibility()).toEqual([true, true]);
  expect(picker.focus).not.toHaveBeenCalled();
  expect(scrollTo).toHaveBeenCalledOnce();
});

it("retains the read error across filter changes until the next successful load", async () => {
  const { root, show, button } = installed();
  list.mockResolvedValue(librarySnapshot([first]));
  const refresh = await show();
  const status = root.at("p", 1);
  const unavailable = "Offline articles are unavailable.";
  list.mockRejectedValueOnce(Error("read failed"));
  await refresh();
  expect(status.textContent).toBe(unavailable);
  await button("Unread").onclick();
  expect(status.textContent).toBe(unavailable);
  await button("Folders").onclick();
  expect(status.textContent).toBe(unavailable);
  await refresh();
  expect(status.textContent).toBe("No folders yet.");
});
