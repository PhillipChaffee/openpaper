import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const phones = [320, 390];
const button = (scope, name) =>
  scope.getByRole("button", { name, exact: true });

async function checkTargets(page, controls) {
  const width = page.viewportSize().width;
  for (const control of controls) {
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    assert.ok(
      box && box.height >= 44,
      `${control} needs 44px of height at ${width}px`,
    );
    assert.ok(
      box.x >= 0 && box.x + box.width <= width,
      `${control} must fit at ${width}px`,
    );
  }
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
}

export async function checkCompactSelection(page, select, story) {
  const original = page.viewportSize();
  const group = page.getByRole("group", { name: "Selected articles" });
  const all = button(group, "Select all shown");
  const cancel = button(group, "Cancel");
  const trash = button(group, "Move to Trash");
  const keep = button(group, "Keep articles");
  const confirm = button(group, "Confirm move to Trash");
  for (const width of phones) {
    await page.setViewportSize({ ...original, width });
    await checkTargets(page, [select]);
    await select.press("Enter");
    await expect(all).toBeFocused();
    await all.press("Space");
    await expect(group.getByRole("status")).toHaveText("3 selected");
    await trash.press("Enter");
    await expect(keep).toBeFocused();
    for (const choice of [keep, confirm])
      await expect(choice).toHaveAccessibleDescription(
        "Move 3 articles to Trash?",
      );
    await checkTargets(page, [
      story,
      all,
      button(group, "Clear selection"),
      cancel,
      button(group, "Archive"),
      trash,
      keep,
      confirm,
    ]);
    await page.keyboard.press("Tab");
    await expect(confirm).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(keep).toBeFocused();
    await keep.press("Enter");
    await expect(confirm).toBeHidden();
    await expect(trash).toBeFocused();
    await cancel.press("Enter");
    await expect(group).toBeHidden();
    await expect(select).toBeFocused();
    await expect(story).not.toHaveAttribute("aria-pressed", /.+/u);
  }
  await page.setViewportSize(original);
}

export async function checkCompactReview(page, review, retry) {
  const original = page.viewportSize();
  for (const width of phones) {
    await page.setViewportSize({ ...original, width });
    await checkTargets(page, [
      review,
      retry,
      page.locator("#article-lifecycle-filter"),
    ]);
  }
  await page.setViewportSize(original);
}
