// Inject quota at the outbox write and invalidate that connection, as observed in Firefox.
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";

export async function verifyQuotaRetry(page) {
  const picker = page.locator("#attachment");
  const status = page.locator("#capture-result output");
  const save = page.getByRole("button", { name: "Save URL" });
  const history = page.locator("#receipts li");
  const before = await history.count();
  await page.locator("input[type=url]").fill("https://example.org/quota-retry");
  await picker.setInputFiles({
    name: "original.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("original"),
  });
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (key?.[0] === "extension-outbox" && value.begin) {
        IDBObjectStore.prototype.put = put;
        this.transaction.db.close();
        throw new DOMException("Test quota", "QuotaExceededError");
      }
      return put.call(this, value, key);
    };
  });
  await save.click();
  await page.waitForFunction(() => !document.querySelector("#page").disabled);
  assert.match(await status.textContent(), /smaller attachment/);
  assert.equal(await history.count(), before);
  assert.equal(await picker.evaluate((el) => el.files[0].name), "original.txt");
  await picker.setInputFiles({
    name: "small.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("a"),
  });
  await save.click();
  await page.waitForFunction(() => !document.querySelector("#page").disabled);
  assert.match(await status.textContent(), /Saved in extension library/);
  assert.equal(await history.count(), before + 1);
}
