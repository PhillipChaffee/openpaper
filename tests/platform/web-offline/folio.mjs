import assert from "node:assert/strict";

// Exercise the packaged reader after a real capture and download. Measure painted
// controls so a hidden action or a second header cannot silently take their place.
export async function checkFolioLayout(page, expect, width) {
  const library = page.locator("#offline-articles");
  const filters = library.locator(".folio-filters");
  const nav = library.locator(".folio-nav");
  const save = page.locator("#article-capture > summary");
  const lead = library.locator(".folio-lead");
  const mobile = width <= 760;
  const first = filters.getByRole("button", { name: "All saves" });
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(nav).toBeInViewport();
  await expect(save).toBeInViewport();
  await expect(lead).toHaveCount(1);
  await expect(lead).toContainText("Loopback article handbook");
  await expect(lead.locator(".folio-source")).toContainText("example.invalid");
  await expect(lead.locator(".folio-excerpt")).toContainText("Synthetic article");
  await expect(lead.locator(".folio-excerpt b")).toHaveCount(0);
  const opener = lead.getByRole("button");
  await expect(opener).toHaveAccessibleDescription(/Synthetic article/u);
  await expect(opener).not.toHaveAccessibleName(/Synthetic article/u);
  const title = await lead.locator("strong").boundingBox();
  assert.ok(title.y < (mobile ? 190 : 270), "The first story starts near the toolbar");
  if (mobile) {
    await expect(page.locator(".masthead p")).not.toBeInViewport();
    const search = library.locator(".folio-search-toggle");
    const controls = [
      first,
      filters.getByRole("button", { name: "Unread" }),
      filters.getByRole("button", { name: "In progress" }),
      search,
      save,
    ];
    const boxes = await Promise.all(controls.map((item) => item.boundingBox()));
    let right = 0;
    for (const box of boxes) {
      assert.ok(box && box.height >= 40 && box.width >= 40);
      assert.ok(box.x >= right - 1 && box.x + box.width <= width + 1);
      assert.ok(box.y + box.height / 2 <= 45, "Phone controls share one top row");
      right = box.x + box.width;
    }
    await search.click();
    const field = library.getByRole("searchbox");
    await expect(field).toBeFocused();
    await field.press("Escape");
    await expect(search).toBeFocused();
    await expect(first).toBeInViewport();
  } else {
    await expect(page.locator(".masthead p")).toBeInViewport();
    const rail = await nav.boundingBox();
    assert.ok(rail.x + rail.width <= title.x, "The sidebar clears the stories");
    await expect(library.getByRole("searchbox")).toBeInViewport();
  }
  await filters.getByRole("button", { name: "In progress" }).click();
  await expect(library.locator("li:visible")).toHaveCount(0);
  await filters.getByRole("button", { name: "Unread" }).click();
  await expect(lead).toBeInViewport();
  await first.click();
  await page.getByRole("link", { name: "Library settings" }).click();
  await expect(page.locator("#library-settings")).toBeFocused();
  await nav.locator('[data-shelf="inbox"]').click();
  await expect(lead.locator("strong")).toBeInViewport({ ratio: 1 });
  await nav.getByRole("button", { name: "Folders" }).click();
  await expect(library.locator("li:visible")).toHaveCount(0);
  await expect(library.getByText("No folders yet.")).toBeInViewport();
  await nav.locator('[data-shelf="inbox"]').click();
}
