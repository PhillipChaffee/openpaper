import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";
import {
  assertToolbarLayout,
  measureToolbarLayout,
} from "../extension-capture/toolbar-layout.mjs";
import { extensionRevisions, usePopup } from "./linked-delivery.mjs";

export const folderArticle = {
  title: "Observations from the ridge",
  text: "Morning observation: 雪 & <sleet> on the ridge.",
};

async function createFolder(reader, origin) {
  await reader.locator("#replica-create").click();
  const [create] = await Promise.all([
    reader.waitForResponse(origin + "/v1/mutations"),
    reader.locator("#folder-send").click(),
  ]);
  assert.equal(create.status(), 200);
  const { command } = create.request().postDataJSON().payload.Mutation;
  assert.equal(command.command, "CreateFolder");
  const id = command.folder;
  await expect(reader.locator("#folder-status")).toHaveText("Folder saved.");
  const filter = reader.locator("#article-folder-filter");
  await reader
    .locator(".folio-nav")
    .getByRole("button", { name: "Folders", exact: true })
    .click();
  await filter.selectOption(id);
  const name = "Expedition <b>雪</b> & notes";
  const original = await filter.locator("option:checked").textContent();
  await reader.locator("#article-folder-name").fill(name);
  const [named] = await Promise.all([
    reader.waitForResponse(origin + "/v2/folders/name"),
    reader
      .getByRole("button", { name: "Save folder name", exact: true })
      .click(),
  ]);
  assert.equal(named.status(), 200);
  const title = name + " · " + original;
  await expect(filter.locator("option:checked")).toHaveText(title);
  return { id, title };
}

async function chooseFolder(popup, folder) {
  await popup.click("#reader-choose-folder");
  await popup.waitFor((id) => {
    const select = document.querySelector("#reader-folder");
    return (
      select.checkVisibility() &&
      !select.disabled &&
      Array.from(select.options).some((o) => o.value === id)
    );
  }, folder.id);
  assert.ok(
    await popup.evaluate(
      () =>
        document.querySelector("#reader-folder-save").disabled &&
        document.querySelector("#reader-folder").value === "",
    ),
  );
  assertToolbarLayout(await popup.evaluate(measureToolbarLayout));
  const chosen = await popup.evaluate((id) => {
    const select = document.querySelector("#reader-folder");
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return select.selectedOptions[0].textContent;
  }, folder.id);
  assert.equal(chosen, folder.title);
  await popup.waitFor((title) => {
    const label = document.querySelector("#reader-folder-selection");
    return (
      label.checkVisibility() &&
      label.textContent === title &&
      !document.querySelector("#reader-folder-save").disabled
    );
  }, folder.title);
  assertToolbarLayout(await popup.evaluate(measureToolbarLayout));
}

async function checkReceipt(reply, url, folder) {
  assert.equal(reply.status(), 200);
  const request = reply.request();
  const headers = await request.allHeaders();
  assert.equal(headers["openpaper-version"], "1");
  assert.equal(headers["openpaper-schema"], "1");
  const envelope = request.postDataJSON();
  assert.deepEqual(Object.keys(envelope).sort(), [
    "data",
    "epoch",
    "filing",
    "folder",
    "frame",
  ]);
  assert.equal(envelope.filing, "folder");
  assert.equal(envelope.folder, folder.id);
  const begin = JSON.parse(envelope.frame).payload.Capture.Begin;
  assert.equal(begin.kind, "BrowserSnapshot");
  assert.equal(begin.observed_url, url);
  assert.equal(begin.title, folderArticle.title);
  assert.equal(begin.payload.mime, "text/plain");
  assert.deepEqual(begin.attachments, []);
  assert.deepEqual(begin.selections, []);
  assert.deepEqual(
    Buffer.from(envelope.data, "base64"),
    Buffer.from(folderArticle.text),
  );
  const ack = await reply.json();
  assert.equal(ack.filing, "folder");
  assert.equal(ack.folder, folder.id);
  assert.equal(ack.receipt.payload.Receipt.capture, begin.capture);
  assert.deepEqual(ack.receipt.payload.Receipt.destination, begin.destination);
}

export async function checkToolbarFolder(
  { sender, reader, extension, page },
  receiver,
  url,
  { origin, owner },
) {
  const posts = [];
  const v2 = origin + "/v2/captures";
  sender.on("request", (request) => {
    if (
      request.method() === "POST" &&
      [origin + "/v1/captures", v2].includes(request.url())
    )
      posts.push(request.url());
  });
  await receiver.reload();
  await expect(receiver.locator("#session-status")).toHaveText(
    "Signed in as " + owner,
  );
  const folder = await createFolder(receiver, origin);
  await reader.getByRole("button", { name: "Download articles" }).click();
  await expect(
    reader
      .locator("#article-folder-filter option")
      .filter({ hasText: folder.title }),
  ).toHaveCount(1);
  await page.goto(url + "?private=omitted#fragment");
  const passage = "Morning observation";
  const paragraph = page.locator("article p").first();
  await paragraph.evaluate((node, length) => {
    const text = node.firstChild;
    document.getSelection().setBaseAndExtent(text, 0, text, length);
  }, passage.length);
  await usePopup(sender, page, extension, async (popup) => {
    const before = await popup.evaluate(extensionRevisions);
    await chooseFolder(popup, folder);
    await popup.click("#reader-folder-cancel");
    await popup.waitFor(
      () =>
        document.querySelector("#reader-choose-folder").checkVisibility() &&
        !document.querySelector("#reader-folder-picker").checkVisibility(),
    );
    assert.deepEqual(posts, []);
    await chooseFolder(popup, folder);
    assert.deepEqual(posts, []);
    assert.deepEqual(await popup.evaluate(extensionRevisions), before);
    assert.equal(
      await paragraph.evaluate(() => document.getSelection().toString()),
      passage,
    );
    const [reply] = await Promise.all([
      reader.waitForResponse(v2),
      popup.click("#reader-folder-save"),
    ]);
    await checkReceipt(reply, url, folder);
    await popup.waitFor(
      () =>
        document.querySelector("#reader-message").textContent ===
        "Saved to folder.",
    );
  });

  await receiver.getByRole("button", { name: "Download articles" }).click();
  const panel = receiver.locator("#offline-articles");
  await panel
    .locator(".folio-nav")
    .getByRole("button", { name: "Folders", exact: true })
    .click();
  const filter = panel.locator("#article-folder-filter");
  await filter.selectOption(folder.id);
  await expect(filter.locator("option:checked")).toHaveText(folder.title);
  const rows = panel.locator(".folio-row:visible");
  await expect(rows.locator("strong")).toHaveText([folderArticle.title]);
  await rows.getByRole("button", { name: folderArticle.title }).click();
  await expect(panel.locator(".article-text")).toBeVisible();
  assert.equal(
    await panel.locator(".article-text").textContent(),
    folderArticle.text,
  );
  await expect(panel.getByText(url, { exact: true })).toBeVisible();
  assert.deepEqual(posts, [v2]);
  console.log(
    "Installed toolbar selected and confirmed one folder save. The second reader opened the exact filed story.",
  );
}
