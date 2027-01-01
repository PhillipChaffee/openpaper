import assert from "node:assert/strict";

export async function verifyReplayRetry(page) {
  const count = await page.locator("#receipts li").count();
  await page.evaluate(() => {
    const request = navigator.locks.request.bind(navigator.locks);
    navigator.locks.request = async (...args) => {
      if (args[0] === "openpaper-extension-replay") {
        navigator.locks.request = request;
        await request(...args);
        return Promise.reject(
          new DOMException("Enumeration failed", "QuotaExceededError"),
        );
      }
      return request(...args);
    };
  });
  await page.locator("input[type=url]").fill("https://example.org/enumeration");
  await page.getByRole("button", { name: "Save URL" }).click();
  await page.waitForFunction(() =>
    /Enumeration failed|storage is full/.test(
      document.querySelector("#capture-result output").textContent,
    ),
  );
  const status = await page.locator("#capture-result output").textContent();
  const id = status.match(/capture:[\w-]+/)?.[0];
  assert.ok(id, status);
  assert.equal(await page.locator("#page").isDisabled(), true);
  await page.getByRole("button", { name: "Retry" }).click();
  await page.waitForFunction(() => !document.querySelector("#page").disabled);
  assert.match(
    await page.locator("#capture-result output").textContent(),
    /Saved in extension library/,
  );
  assert.equal(await page.locator("#receipts li").count(), count + 1);
  const receipts = await page.evaluate(async () => {
    const { openLibrary, replay } = await import("./client.js");
    const { db } = await openLibrary();
    try {
      return (await replay(db)).map(
        (bytes) => JSON.parse(new TextDecoder().decode(bytes)).payload.Receipt,
      );
    } finally {
      db.close();
    }
  });
  assert.equal(receipts.filter((r) => r.capture === id).length, 1);
  assert.equal(new Set(receipts.map((r) => r.item)).size, count + 1);
}

export async function verifyFirstUseRetry(page) {
  const context = await page.context().browser().newContext();
  try {
    const fresh = await context.newPage();
    await fresh.addInitScript(() => {
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (...args) => {
        indexedDB.open = open;
        throw new DOMException("First open failed", "QuotaExceededError");
      };
    });
    await fresh.goto(page.url());
    await fresh.waitForFunction(() =>
      document
        .querySelector("#capture-result output")
        ?.textContent.includes("First open failed"),
    );
    assert.equal(
      await fresh.getByRole("button", { name: "Retry" }).isVisible(),
      true,
    );
    await fresh.getByRole("button", { name: "Retry" }).click();
    await fresh.waitForFunction(
      () => !document.querySelector("#page").disabled,
    );
    await fresh.getByText("Other save options", { exact: true }).click();
    await fresh
      .locator("input[type=url]")
      .fill("https://example.org/first-use");
    await fresh.getByRole("button", { name: "Save URL" }).click();
    await fresh.waitForFunction(
      () => document.querySelectorAll("#receipts li").length === 1,
    );
  } finally {
    await context.close();
  }
}
