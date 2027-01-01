import assert from "node:assert/strict";

export async function checkShelfOrder(page, expect, nav, mobile) {
  const names = mobile
    ? ["Library", "Folders", "Favorites", "Archive", "Notes"]
    : ["Reading list", "Favorites", "Archive", "Notes", "Trash", "Folders"];
  const buttons = names.map((name) =>
    nav.getByRole("button", { name, exact: true }),
  );
  const boxes = await Promise.all(
    buttons.map((button) => button.boundingBox()),
  );
  const coordinates = boxes.map((box) => (mobile ? box.x : box.y));
  assert.deepEqual(
    coordinates,
    [...coordinates].sort((a, b) => a - b),
  );
  const settings = page.getByRole("link", { name: "Library settings" });
  const settingsBox = await settings.boundingBox();
  assert.ok((mobile ? settingsBox.x : settingsBox.y) > coordinates.at(-1));
  const targets = [...boxes, settingsBox];
  for (const box of targets) assert.ok(box.width >= 44 && box.height >= 44);
  if (mobile) {
    const slot = targets[0].width;
    let right = 0;
    for (const box of targets) {
      assert.ok(Math.abs(box.width - slot) <= 1);
      assert.ok(box.x >= right - 1);
      right = box.x + box.width;
    }
    assert.ok(right <= page.viewportSize().width + 1);
  }
  await expect(nav.getByRole("button")).toHaveCount(names.length);
  for (const [index, name] of names.entries())
    await expect(nav.getByRole("button").nth(index)).toHaveAccessibleName(name);
  await buttons[0].focus();
  for (const button of [...buttons.slice(1), settings]) {
    await page.keyboard.press("Tab");
    await expect(button).toBeFocused();
  }
  for (const button of [...buttons].reverse()) {
    await page.keyboard.press("Shift+Tab");
    await expect(button).toBeFocused();
  }
}

async function checkResponsiveShelves(page, expect, nav, filters, lead) {
  const viewport = page.viewportSize();
  const folders = nav.getByRole("button", { name: "Folders" });
  const archive = nav.getByRole("button", { name: "Archive" });
  const trash = nav.getByRole("button", { name: "Trash" });
  const unread = filters.getByRole("button", { name: "Unread" });
  const original = await folders.elementHandle();
  const setting = page.locator("#automatic-downloads");
  const optedIn = await setting.isChecked();
  await unread.click();
  await folders.focus();
  const scroll = await page.evaluate(() => window.scrollY);
  for (const width of [760, 761, 760, 761]) {
    await page.setViewportSize({ ...viewport, width });
    await expect(folders).toBeFocused();
    await expect(
      nav.getByRole("button").nth(width === 760 ? 1 : 5),
    ).toHaveAccessibleName("Folders");
    assert.ok(
      await folders.evaluate(
        (button, retained) => button === retained,
        original,
      ),
    );
    await expect(unread).toHaveAttribute("aria-pressed", "true");
    await expect(nav.locator('[data-shelf="inbox"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(lead).toHaveCount(1);
    assert.equal(await setting.isChecked(), optedIn);
    assert.equal(await page.evaluate(() => window.scrollY), scroll);
    await checkShelfOrder(page, expect, nav, width === 760);
    await folders.focus();
  }
  await trash.click();
  await trash.focus();
  await page.setViewportSize({ ...viewport, width: 760 });
  await expect(archive).toBeFocused();
  await expect(nav.locator('[data-shelf="trash"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.setViewportSize(viewport);
  await expect(archive).toBeFocused();
  await expect(nav.locator("[data-shelf]")).toHaveCount(6);
  await expect(
    page.getByRole("link", { name: "Library settings" }),
  ).toHaveCount(1);
  await expect(trash).toHaveAttribute("aria-pressed", "true");
  await nav.getByRole("button", { name: "Reading list" }).click();
}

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
  await checkShelfOrder(page, expect, nav, mobile);
  await expect(save).toBeInViewport();
  await expect(lead).toHaveCount(1);
  await expect(lead).toContainText("Loopback article handbook");
  await expect(lead.locator(".folio-source")).toContainText("example.invalid");
  await expect(lead.locator(".folio-excerpt")).toContainText(
    "Synthetic article",
  );
  await expect(lead.locator(".folio-excerpt b")).toHaveCount(0);
  const opener = lead.getByRole("button");
  await expect(opener).toHaveAccessibleDescription(/Synthetic article/u);
  await expect(opener).not.toHaveAccessibleName(/Synthetic article/u);
  const title = await lead.locator("strong").boundingBox();
  assert.ok(
    title.y < (mobile ? 190 : 270),
    "The first story starts near the toolbar",
  );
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
      assert.ok(
        box.y + box.height / 2 <= 45,
        "Phone controls share one top row",
      );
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
    await checkResponsiveShelves(page, expect, nav, filters, lead);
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
