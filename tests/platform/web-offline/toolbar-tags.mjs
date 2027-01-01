import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";
import { withinBrowserTimeout } from "../extension-capture/browser-timeout.mjs";
import { extensionRevisions, usePopup } from "./linked-delivery.mjs";

export const taggedArticle = {
  title: "Winter field survey",
  text: "Visible survey notes: 雪 & <ice> on the lake.",
};

async function createNamedTags(receiver, origin) {
  // The folder journey leaves its article open. Its tags also exercise the
  // distinction between a matching folder story and a matching root story.
  const panel = receiver.locator(".article-tags");
  await panel.locator("summary").click();
  const choices = [];
  for (const name of ["Survey <b>雪</b>", "Lakes & rivers"]) {
    const picker = panel.getByLabel("Choose a tag");
    await picker.selectOption({ label: "New tag" });
    await panel.getByLabel("Tag name").fill(name);
    const [reply] = await Promise.all([
      receiver.waitForResponse(origin + "/v2/tags/name"),
      panel.getByRole("button", { name: "Create and add" }).click(),
    ]);
    assert.equal(reply.status(), 200);
    const pairing = await reply.json();
    assert.equal(pairing.name, name);
    assert.match(pairing.tag, /^tag:[0-9a-f-]+$/u);
    const option = picker.locator('option[value="' + pairing.tag + '"]');
    await expect(option).toContainText(name + " · Tag ");
    const title = await option.textContent();
    await expect(panel.locator("li").filter({ hasText: title })).toBeVisible();
    choices.push({ id: pairing.tag, title });
  }
  return choices;
}

async function chooseTags(popup, choices) {
  await popup.click("#reader-choose-tags");
  await popup.waitFor(() =>
    document.querySelector("#reader-tag-save").checkVisibility(),
  );
  assert.ok(
    await popup.evaluate(
      () => document.querySelector("#reader-tag-save").disabled,
    ),
  );
  assert.equal(
    await popup.evaluate(() =>
      document.querySelector("#reader-tag-save").textContent.trim(),
    ),
    "Save with tags",
  );
  for (const { id, title } of choices) {
    const selector = '#reader-tags input[value="' + id + '"]';
    assert.deepEqual(
      await popup.evaluate((selector) => {
        const box = document.querySelector(selector);
        const label = box.labels[0];
        return [
          box.type,
          box.checked,
          label.textContent,
          label.querySelector("span").childElementCount,
        ];
      }, selector),
      ["checkbox", false, title, 0],
    );
    await popup.click(selector);
    assert.ok(
      await popup.evaluate(
        (selector) => document.querySelector(selector).checked,
        selector,
      ),
    );
  }
  await popup.waitFor(
    () => !document.querySelector("#reader-tag-save").disabled,
  );
}

async function checkTaggedReply(reply, url, ids) {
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
    "frame",
    "tags",
  ]);
  assert.equal(envelope.filing, "inbox");
  assert.deepEqual(envelope.tags, ids);
  const begin = JSON.parse(envelope.frame).payload.Capture.Begin;
  assert.equal(begin.kind, "BrowserSnapshot");
  assert.equal(begin.title, taggedArticle.title);
  assert.equal(begin.observed_url, url);
  assert.equal(begin.payload.mime, "text/plain");
  assert.deepEqual(begin.attachments, []);
  assert.deepEqual(begin.selections, []);
  assert.deepEqual(
    Buffer.from(envelope.data, "base64"),
    Buffer.from(taggedArticle.text),
  );
  const ack = await reply.json();
  assert.equal(ack.filing, "inbox");
  assert.deepEqual(ack.tags, ids);
  assert.equal(ack.receipt.payload.Receipt.capture, begin.capture);
  assert.deepEqual(ack.receipt.payload.Receipt.destination, begin.destination);
}

export async function checkToolbarTags(
  { sender, reader, extension },
  receiver,
  url,
  { origin },
) {
  const choices = await createNamedTags(receiver, origin);
  const ids = choices.map(({ id }) => id).sort();
  // Pick in reverse wire order so preserving click order would fail the proof.
  choices.sort((a, b) => (a.id < b.id ? 1 : -1));
  await reader.getByRole("button", { name: "Download articles" }).click();
  for (const { id, title } of choices)
    await expect(
      reader.locator('#article-tag-filter option[value="' + id + '"]'),
    ).toHaveText(title);

  const page = await withinBrowserTimeout(sender.newPage(), "tagged article");
  await page.goto(url + "?private=omitted#fragment");
  await page
    .locator("article p")
    .first()
    .evaluate((node) =>
      document
        .getSelection()
        .setBaseAndExtent(node.firstChild, 0, node.firstChild, 7),
    );
  const v2 = origin + "/v2/captures";
  const posts = [];
  sender.on("request", (request) => {
    if (
      request.method() === "POST" &&
      [origin + "/v1/captures", v2].includes(request.url())
    )
      posts.push(request.url());
  });
  await usePopup(sender, page, extension, async (popup) => {
    const before = await popup.evaluate(extensionRevisions);
    await chooseTags(popup, choices);
    await popup.click("#reader-tag-cancel");
    await popup.waitFor(() =>
      document.querySelector("#reader-choose-tags").checkVisibility(),
    );
    assert.deepEqual(await popup.evaluate(extensionRevisions), before);
    assert.deepEqual(posts, []);
    await chooseTags(popup, choices);
    assert.deepEqual(await popup.evaluate(extensionRevisions), before);
    assert.deepEqual(posts, []);
    assert.equal(
      await page.evaluate(() => document.getSelection().toString()),
      "Visible",
    );
    const [reply] = await Promise.all([
      reader.waitForResponse(v2),
      popup.click("#reader-tag-save"),
    ]);
    await checkTaggedReply(reply, url, ids);
    await popup.waitFor(
      () =>
        document.querySelector("#reader-message").textContent ===
        "Saved with tags.",
    );
  });

  // The linked reader downloads the accepted capture as part of delivery.
  const panel = reader.locator("#offline-articles");
  await panel
    .locator(".folio-nav")
    .getByRole("button", { name: "Folders", exact: true })
    .click();
  await panel
    .locator("#article-folder-filter")
    .selectOption({ label: "No folder" });
  const filter = panel.getByRole("combobox", { name: "Filter by tag" });
  const rows = panel.locator(".folio-row:visible");
  for (const { id, title } of choices) {
    await filter.selectOption({ label: title });
    await expect(filter).toHaveValue(id);
    await expect(rows.locator("strong")).toHaveText([taggedArticle.title]);
  }
  await panel
    .locator(".folio-nav")
    .getByRole("button", { name: "Reading list", exact: true })
    .click();
  await filter.selectOption({ label: choices[0].title });
  await expect(rows.locator("strong")).toHaveText([taggedArticle.title]);
  await rows.getByRole("button", { name: taggedArticle.title }).click();
  await expect(panel.getByText(url, { exact: true })).toBeVisible();
  await expect(panel.locator(".article-text")).toHaveText(taggedArticle.text);
  const tags = panel.locator(".article-tags");
  await tags.locator("summary").click();
  await expect(tags.locator("li")).toHaveCount(choices.length);
  assert.deepEqual(
    (await tags.locator("li").allTextContents()).sort(),
    choices.map(({ title }) => title).sort(),
  );
  assert.deepEqual(posts, [v2]);
  console.log(
    "Installed toolbar canceled without sending, then explicitly saved a root Inbox story with both confirmed tags.",
  );
}
