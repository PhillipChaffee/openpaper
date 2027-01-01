import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

export async function checkTabOrder(page, ...controls) {
  await controls[0].focus();
  for (const control of controls.slice(1)) {
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
  }
  for (const control of controls.slice(0, -1).reverse()) {
    await page.keyboard.press("Shift+Tab");
    await expect(control).toBeFocused();
  }
}
