import { checkTabOrder } from "./list-tab-order.mjs";
import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

import { checkFieldSearch } from "./organization-search.mjs";

export const tagName = "Field notes <Atlas> · Research reading group";
const tagLabel = tagName + " · Tag 1";

function controls(page) {
  const shelf = page.locator("#offline-articles");
  return {
    tag: shelf.getByRole("combobox", { name: "Filter by tag" }),
    order: shelf.getByRole("combobox", { name: "Order articles" }),
    searchToggle: shelf.getByRole("button", {
      name: "Search library",
      exact: true,
    }),
    titles: shelf.locator(".folio-stories .folio-title:visible"),
  };
}

async function chooseNamedTag(picker, id) {
  const option = picker.getByRole("option", { name: tagLabel, exact: true });
  await expect(option).toHaveAttribute("value", id);
  await picker.selectOption({ label: tagLabel });
  await expect(picker).toHaveValue(id);
}

export async function checkPopulatedToolbar(page, id, newest) {
  const { tag, order, titles, searchToggle } = controls(page);
  const select = page.getByRole("button", {
    name: "Select articles",
    exact: true,
  });
  const viewport = page.viewportSize();
  await chooseNamedTag(tag, id);
  await expect(titles).toHaveText([newest[2]]);
  await expect(select).toBeEnabled();
  const status = page.getByRole("group", {
    name: "Reading status on this device",
  });
  for (const width of [768, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      width,
    );
    const buttons = ["All saves", "Unread", "In progress"].map((name) =>
      status.getByRole("button", { name, exact: true }),
    );
    const actions = [...buttons, select, tag, order];
    if (width === 390) actions.push(searchToggle);
    for (const control of actions) await control.click({ trial: true });
    const boxes = await Promise.all(
      actions.map((control) => control.boundingBox()),
    );
    for (const [index, box] of boxes.entries()) {
      assert.ok(
        box && box.width > 0 && box.x >= 0 && box.x + box.width <= width,
      );
      for (const other of boxes.slice(0, index)) {
        assert.ok(
          box.x >= other.x + other.width ||
            other.x >= box.x + box.width ||
            box.y >= other.y + other.height ||
            other.y >= box.y + box.height,
          `Toolbar controls overlap at ${width}px`,
        );
      }
    }
    if (width === 390) {
      const story = page.locator(".folio-stories .folio-open:visible");
      await checkTabOrder(page, story, order, tag, select);
      for (const picker of [tag, order])
        assert.ok((await picker.boundingBox()).height >= 44);
    }
  }
  await page.setViewportSize(viewport);
  await tag.selectOption({ label: "All tags" });
  await expect(titles).toHaveText(newest);
}

export async function browseOfflineTags(page, expected) {
  const viewport = page.viewportSize();
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: viewport.height });
    await browseAtWidth(page, expected, width === 320);
  }
  await page.setViewportSize(viewport);
}

async function browseAtWidth(page, expected, compact) {
  const { tag, order, titles, searchToggle } = controls(page);
  const [later, notebook, handbook] = expected.titles;
  await expect(order.locator("option:checked")).toHaveText("Newest first");
  await order.selectOption({ label: "Manual" });
  await expect(titles).toHaveText([notebook, handbook, later]);
  await chooseNamedTag(tag, expected.tag);
  await expect(titles).toHaveText([handbook]);
  await tag.selectOption({ label: "Untagged" });
  await expect(titles).toHaveText([notebook, later]);

  const search = page.getByRole("searchbox", {
    name: "Search offline articles",
  });
  if (compact) {
    await expect(search).toBeHidden();
    await searchToggle.click();
    await expect(search).toBeFocused();
  }
  await search.fill('"synthetic article"');
  await search.press("Enter");
  await expect(titles).toHaveText([notebook]);
  await tag.selectOption({ label: "All tags" });
  await expect(titles).toHaveText([notebook, handbook]);
  await chooseNamedTag(tag, expected.tag);
  await expect(titles).toHaveText([handbook]);
  await search.fill("notebook");
  await search.press("Enter");
  const empty = "No matching offline articles in " + tagLabel + ".";
  await expect(page.getByRole("status").filter({ hasText: empty })).toHaveText(
    empty,
  );
  await expect(titles).toHaveCount(0);
  await tag.selectOption({ label: "Untagged" });
  await expect(titles).toHaveText([notebook]);

  await tag.selectOption({ label: "All tags" });
  await checkFieldSearch(
    page,
    search,
    titles,
    expected.exampleDomainTitles,
    notebook,
    compact,
  );

  if (compact) {
    await page
      .getByRole("button", { name: "Cancel search", exact: true })
      .click();
    await expect(searchToggle).toHaveAttribute("aria-expanded", "false");
    await expect(search).toBeHidden();
  } else {
    await page
      .getByRole("button", { name: "Clear search", exact: true })
      .click();
  }
  await expect(titles).toHaveText([notebook, handbook, later]);
  await tag.selectOption({ label: "All tags" });
  await order.selectOption({ label: "Newest first" });
  await expect(titles).toHaveText(expected.titles);
}
