import assert from "node:assert/strict";
import {
  measureToolbarLayout,
  assertToolbarLayout,
} from "./toolbar-layout.mjs";

// Use a real, resizable document viewport without depending on native popup timing.
export async function verifyToolbarMeasurement(context) {
  const page = await context.newPage();
  try {
    await page.setContent(
      '<iframe style="width:390px;height:300px;border:0"></iframe>',
    );
    const frame = page.frames()[1];
    await frame.setContent(`<!doctype html>
      <style>body { margin: 0 } button { width: 100% }</style>
      <button>Fixture</button>`);
    assertToolbarLayout(await frame.evaluate(measureToolbarLayout));

    await frame.locator("button").evaluate((button) => {
      button.style.width = "420px";
    });
    const overflow = await frame.evaluate(measureToolbarLayout);
    assert.equal(overflow.stable, true);
    assert.equal(overflow.scroll, 420);
    assert.throws(() => assertToolbarLayout(overflow), {
      code: "ERR_ASSERTION",
    });
    await frame.locator("button").evaluate((button) => {
      button.style.width = "100%";
    });

    // Begin with overflow and change both host dimensions across real paint frames.
    await frame.evaluate(() => {
      document.body.style.width = "390px";
      const host = window.frameElement;
      host.style.width = "180px";
      const nextFrame = window.requestAnimationFrame.bind(window);
      const widths = [210, 240, 270, 300, 330, 360, 390];
      const heights = [320, 340, 360];
      window.requestAnimationFrame = (callback) =>
        nextFrame((time) => {
          if (widths.length) host.style.width = `${widths.shift()}px`;
          else if (heights.length) host.style.height = `${heights.shift()}px`;
          else window.requestAnimationFrame = nextFrame;
          callback(time);
        });
    });
    assert.equal(await frame.evaluate(() => innerWidth), 180);
    const settled = await frame.evaluate(measureToolbarLayout);
    assertToolbarLayout(settled);
    assert.equal(settled.width, 390);
    assert.equal(settled.height, 360);
  } finally {
    await page.close();
  }
}
