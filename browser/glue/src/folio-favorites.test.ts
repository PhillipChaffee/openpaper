import { expect, it, vi } from "vitest";
import { first, list, librarySnapshot, read, second } from "./articles-fixture";
import { installed } from "./folio-fixture";
import type { FavoriteControls } from "./favorite-controls";

it("repaints the retained open reader and filtered library when known favorite decisions arrive", async () => {
  const favorites = {
    current: () => true,
    present: vi.fn<FavoriteControls["present"]>(),
    choose: vi.fn<FavoriteControls["choose"]>(),
    sync: vi.fn(),
  };
  const { root, show, button, visibility } = installed(favorites);
  list.mockResolvedValue(librarySnapshot([first]));
  const refresh = await show();
  const row = root.at("li").at("button");
  const arrived = favorites.present.mock.lastCall;
  if (!arrived) throw Error("Missing favorite presentation");
  const [rows, repaint] = arrived;
  rows[0]?.favoriteChanged?.(null, false, false);
  read.mockResolvedValue({ text: "Verified" });
  await row.onclick();
  const toggle = button("Favorite");
  expect((toggle as unknown as HTMLButtonElement).disabled).toBe(true);
  await toggle.onclick();
  expect(favorites.choose).not.toHaveBeenCalled();
  expect(toggle.setAttribute).toHaveBeenCalledWith(
    "aria-label",
    "Favorite on this device",
  );
  rows[0]?.favoriteChanged?.(true, true);
  repaint();
  expect(toggle.setAttribute).toHaveBeenCalledWith("aria-label", "Favorite");
  expect(toggle.setAttribute).toHaveBeenCalledWith("aria-pressed", "true");
  expect((toggle as unknown as HTMLButtonElement).disabled).toBe(false);
  expect(button("Favorite")).toBe(toggle);
  await toggle.onclick();
  expect(favorites.choose).toHaveBeenCalledWith(
    { item: first.id, generation: first.generation },
    false,
  );
  expect(toggle.setAttribute).toHaveBeenCalledWith("aria-pressed", "false");
  expect(button("Favorite")).toBe(toggle);
  await button("← Back to articles").onclick();
  await button("Favorites").onclick();
  expect(visibility()).toEqual([false]);
  list.mockResolvedValue(librarySnapshot([first, second]));
  await refresh();
  const newer = favorites.present.mock.lastCall;
  if (!newer) throw Error("Missing updated favorite presentation");
  newer[0]
    .find((entry) => entry.summary.id === second.id)
    ?.favoriteChanged?.(true, true);
  newer[1]();
  expect(visibility()).toEqual([true, false]);
  expect(root.find("li").at(-1)?.at("button")).toBe(row);
  expect(favorites.choose).toHaveBeenCalledOnce();
});
