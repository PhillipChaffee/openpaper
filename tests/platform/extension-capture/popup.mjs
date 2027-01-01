// Exercise the packaged popup on the fixture origin with one permanently failing draft.
import { verifyPopupAppearance } from "./popup-appearance.mjs";
import { verifyFirstUseRetry, verifyReplayRetry } from "./retry.mjs";
import { verifyNativeRetry } from "./native-retry.mjs";
import { verifyQuotaRetry } from "./remediation.mjs";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { URL } from "node:url";

export async function verifyPopup(page, url, previous) {
  const broken = "capture:00000000-0000-0000-0000-000000000001";
  await page.evaluate(async (id) => {
    const { openLibrary } = await import("./client.js");
    const { commitRows } = await import("./storage.js");
    const { db, library } = await openLibrary();
    await commitRows(db, ["extension-outbox", id], {
      expected: 0,
      rows: [
        [
          "pending",
          { destination: { Local: library }, begin: new Uint8Array() },
        ],
      ],
    });
    db.close();
  }, broken);
  await page.goto(new URL("popup.html", url).href);
  const save = page.getByRole("button", { name: "Save URL" });
  const attachment = page.locator("#attachment");
  const address = page.locator("input[type=url]");
  const history = page.locator("#receipts li");
  await page.waitForFunction(() => !document.querySelector("#page").disabled);
  await verifyPopupAppearance(page);
  await page.getByText("Other save options", { exact: true }).click();
  await page.getByText("Saved receipts", { exact: true }).click();
  assert.equal(await save.isEnabled(), true);
  assert.match(await page.locator("#capture-result output").textContent(), /Queued for retry/);
  assert.match(await history.first().textContent(), new RegExp(previous.item));
  await attachment.setInputFiles({
    name: "explicit.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("authorized attachment"),
  });
  assert.equal(
    await page.locator("#capture-attachment").textContent(),
    "Attachment: explicit.txt",
  );
  const desktop = page.locator("#desktop");
  await desktop.fill("library:test-desktop");
  assert.equal(
    await page.locator("#capture-destination").textContent(),
    "Save to desktop library library:test-desktop",
  );
  await desktop.clear();
  assert.equal(
    await page.locator("#capture-destination").textContent(),
    "Save to your extension library on this device.",
  );
  await page.getByText("Other save options", { exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector("#save-options").open,
  );
  await address.fill("https://user:pass@example.org/");
  await save.click();
  await page.waitForFunction(() =>
    document
      .querySelector("#capture-result output")
      .textContent.includes("without credentials"),
  );
  assert.equal(await attachment.evaluate((input) => input.files.length), 1);
  assert.equal(
    await page.locator("#capture-attachment").textContent(),
    "Attachment: explicit.txt",
  );
  for (const [i, path] of ["first", "second"].entries()) {
    await address.fill("https://example.org/" + path);
    await save.click();
    await page.waitForFunction(
      (n) => document.querySelectorAll("#receipts li").length === n,
      i + 2,
    );
    assert.equal(await attachment.evaluate((input) => input.files.length), 0);
    assert.equal(await page.locator("#capture-attachment").textContent(), "");
    assert.match(
      await page.locator("#capture-result output").textContent(),
      /Saved in extension library/,
    );
  }
  await page.reload();
  await page.waitForFunction(() => !document.querySelector("#page").disabled);
  await page.getByText("Saved receipts", { exact: true }).click();
  await page.getByText("Other save options", { exact: true }).click();
  assert.equal(await history.count(), 3);
  assert.match(await page.locator("#capture-result output").textContent(), /^Queued for retry/);
  const lengths = await page.evaluate(async () => {
    const { openLibrary, replay } = await import("./client.js");
    const { readRow } = await import("./storage.js");
    const { db, library } = await openLibrary();
    const recorded = {};
    for (const bytes of await replay(db)) {
      const receipt = JSON.parse(new TextDecoder().decode(bytes)).payload
        .Receipt;
      const row = await readRow(
        db,
        ["library", library],
        "capture/" + receipt.capture,
      );
      const manifest = JSON.parse(new TextDecoder().decode(row.begin)).payload
        .Capture.Begin;
      recorded[manifest.observed_url] = manifest.attachments.length;
    }
    db.close();
    return recorded;
  });
  assert.equal(lengths["https://example.org/first"], 1);
  assert.equal(lengths["https://example.org/second"], 0);
  await verifyQuotaRetry(page);
  await verifyNativeRetry(page);
  const cases = await Promise.allSettled([
    verifyFirstUseRetry(page),
    verifyReplayRetry(page),
  ]);
  assert.deepEqual(
    cases.map((result) =>
      result.status === "fulfilled" ? "passed" : String(result.reason),
    ),
    ["passed", "passed"],
  );
}
