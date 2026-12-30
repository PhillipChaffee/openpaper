import assert from "node:assert/strict";

const highlight = "openpaper-match";

export async function checkFindClosed(page, expect) {
  await expect.poll(() => page.evaluate((name) => CSS.highlights.has(name), highlight)).toBe(false);
}

async function visibleMatch(body) {
  return body.evaluate((node, name) => {
    const match = CSS.highlights.get(name)?.values().next().value;
    if (!match || match.startContainer !== node.firstChild || match.endContainer !== node.firstChild) return null;
    const box = node.getBoundingClientRect();
    const span = match.getBoundingClientRect();
    return {
      text: match.toString(),
      start: match.startOffset,
      visible: span.bottom > box.top && span.top < box.bottom && span.top < innerHeight && span.bottom > 0,
    };
  }, highlight);
}

export async function checkFind(page, body, text, expect) {
  const panel = page.locator(".article-find");
  const summary = panel.locator("summary");
  const input = panel.getByLabel("Word or phrase");
  const status = panel.locator("output");
  const previous = panel.getByRole("button", { name: "Previous match" });
  const next = panel.getByRole("button", { name: "Next match" });
  const locate = async (phrase) => {
    await input.fill(phrase);
    await input.press("Enter");
  };
  const selected = async (literal, start) =>
    expect.poll(() => visibleMatch(body)).toEqual({ text: literal, start, visible: true });
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await expect(page.locator(".article-typography")).not.toHaveAttribute("open");
  await locate("missing horticulture");
  await expect(status).toHaveText("No matches in this article.");
  await locate("!");
  await expect(status).toContainText("1 to 32 words");
  await locate("e WITH");
  const literal = "e\u0301 with";
  await expect(status).toHaveText("Match 1 of 140");
  await selected(literal, text.indexOf(literal));
  await previous.click();
  await expect(status).toHaveText("Match 140 of 140");
  await selected(literal, text.lastIndexOf(literal));
  await next.click();
  await selected(literal, text.indexOf(literal));
  await input.fill("cafe lantern");
  await checkFindClosed(page, expect);
  await input.press("Enter");
  await expect(status).toHaveText("Match 1 of 1");
  await expect(previous).toBeDisabled();
  await expect(next).toBeDisabled();
  await selected("CAFÉ lantern", text.indexOf("CAFÉ"));
  const original = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 640 });
  await input.press("Enter");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await selected("CAFÉ lantern", text.indexOf("CAFÉ"));
  await page.setViewportSize({ width: 320, height: 480 });
  await input.press("Enter");
  await selected("CAFÉ lantern", text.indexOf("CAFÉ"));
  await page.setViewportSize(original);
  await input.press("Escape");
  await expect(summary).toBeFocused();
  await expect(panel).not.toHaveAttribute("open");
  await checkFindClosed(page, expect);
  await expect(input).toHaveValue("");
  await summary.press("Enter");
  await expect(input).toBeFocused();
  await locate("greenhouse");
  await selected("greenhouse", text.indexOf("greenhouse"));
  assert.equal(await body.textContent(), text);
  assert.equal(await body.evaluate((node) => node.childNodes.length), 1);
}
