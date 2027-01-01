import assert from "node:assert/strict";
import { checkToolbarFolder, folderArticle } from "./toolbar-folder.mjs";
import { checkToolbarTags, taggedArticle } from "./toolbar-tags.mjs";
import { join } from "node:path";
import { withinBrowserTimeout } from "../extension-capture/browser-timeout.mjs";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";
import {
  checkToolbarPermissions,
  linkToolbar,
  usePopup,
  withToolbarFixture,
} from "./linked-delivery.mjs";

const source = {
  title: "Archive field notes",
  text: "Keep this visible field observation. 雪 & <clouds>.",
};

async function checkSnapshot(request, url) {
  const headers = await request.allHeaders();
  assert.equal(headers["openpaper-version"], "1");
  assert.equal(headers["openpaper-schema"], "1");
  const envelope = request.postDataJSON();
  assert.equal(envelope.filing, "archive");
  const begin = JSON.parse(envelope.frame).payload.Capture.Begin;
  assert.equal(begin.kind, "BrowserSnapshot");
  assert.equal(begin.observed_url, url);
  assert.equal(begin.title, source.title);
  assert.deepEqual(begin.attachments, []);
  assert.deepEqual(begin.selections, []);
  assert.equal(begin.payload.mime, "text/plain");
  assert.deepEqual(
    Buffer.from(envelope.data, "base64"),
    Buffer.from(source.text),
  );
  return begin.capture;
}

async function archiveFromToolbar(sender, url, credentials, options) {
  const post = options.origin + "/v2/captures";
  const posts = [];
  sender.on("request", (request) => {
    if (
      request.method() === "POST" &&
      [post, options.origin + "/v1/captures"].includes(request.url())
    )
      posts.push(request);
  });
  const { reader, extension } = await linkToolbar(sender, credentials, options);
  const page = await withinBrowserTimeout(sender.newPage(), "Archive article");
  await page.goto(url + "?synthetic=omitted#fragment");
  await page
    .locator("article p")
    .first()
    .evaluate((node) => document.getSelection().selectAllChildren(node));
  await usePopup(sender, page, extension, async (popup) => {
    await popup.waitFor(
      (target) => {
        const label = document.querySelector("#reader-target");
        return label.checkVisibility() && label.textContent === target;
      },
      options.origin + " · " + options.owner,
    );
    assert.equal(
      await popup.evaluate(() =>
        document.querySelector("#reader-archive").textContent.trim(),
      ),
      "Save to Archive",
    );
    assert.equal(posts.length, 0);
    const [lost] = await Promise.all([
      reader.waitForResponse(post),
      popup.click("#reader-archive"),
    ]);
    assert.equal(lost.status(), 502);
    await popup.waitFor(
      () =>
        document.querySelector("#reader-send").textContent === "Retry archive",
    );
  });

  assert.deepEqual(
    posts.map((request) => request.url()),
    [post],
  );
  const capture = await checkSnapshot(posts[0], url);
  const first = options.loss.first();
  const acknowledged = JSON.parse(first.toString("utf8"));
  assert.equal(acknowledged.filing, "archive");
  assert.equal(acknowledged.receipt.payload.Receipt.capture, capture);

  const other = await withinBrowserTimeout(
    sender.newPage(),
    "alternate Archive article",
  );
  await other.goto(new URL("/other", url).href);
  await expect(other).toHaveTitle("Another page");
  // Capture refuses editable documents, so an accidental recapture would fail the retry.
  await withinBrowserTimeout(
    other.evaluate(() => {
      document.designMode = "on";
    }),
    "making the alternate article editable",
  );
  await usePopup(sender, other, extension, async (popup) => {
    await popup.waitFor((title) => {
      const label = document.querySelector("#reader-target");
      const retry = document.querySelector("#reader-send");
      return (
        label.checkVisibility() &&
        label.textContent.includes(title) &&
        retry.checkVisibility() &&
        retry.textContent === "Retry archive"
      );
    }, source.title);
    assert.equal(
      posts.length,
      1,
      "Restoring the popup must not resend the article",
    );
    const [reply] = await Promise.all([
      reader.waitForResponse(post),
      popup.click("#reader-send"),
    ]);
    assert.equal(reply.status(), 200);
    assert.deepEqual(await reply.body(), first);
    await popup.waitFor(
      () =>
        document.querySelector("#reader-message").textContent ===
        "Original Archive save confirmed.",
    );
    await checkToolbarPermissions(popup);
  });
  await usePopup(sender, reader, extension, async (popup) => {
    await popup.click("#reader-archive");
    await popup.waitFor(() =>
      document
        .querySelector("#reader-message")
        .textContent.includes("Open an article in another tab"),
    );
  });
  assert.deepEqual(
    posts.map((request) => request.url()),
    [post, post],
  );
  assert.deepEqual(posts[1].postDataBuffer(), posts[0].postDataBuffer());
  await checkSnapshot(posts[1], url);
  return { sender, reader, extension, page };
}

async function readingListTitles(page) {
  const articles = page.locator("#offline-articles");
  await articles
    .locator(".folio-nav")
    .getByRole("button", { name: "Reading list", exact: true })
    .click();
  return articles.locator(".folio-row:visible strong");
}

async function checkShelves(page, inboxTitles, archiveUrl) {
  const articles = page.locator("#offline-articles");
  const nav = articles.locator(".folio-nav");
  const rows = articles.locator(".folio-row:visible");
  await expect(await readingListTitles(page)).toHaveText(inboxTitles);
  await nav.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.locator("strong")).toHaveText(source.title);
  await expect(rows.locator(".article-lifecycle")).toHaveText("Archived");
  await rows.getByRole("button", { name: source.title }).click();
  await expect(
    articles.getByRole("heading", { name: source.title, exact: true }),
  ).toBeVisible();
  await expect(articles.getByText(archiveUrl, { exact: true })).toBeVisible();
  const body = articles.locator(".article-text");
  await expect(body).toBeVisible();
  assert.equal(await body.textContent(), source.text);
}

export async function checkToolbarArchive(
  page,
  credentials,
  expectedInboxTitles,
  options,
) {
  const titles = await readingListTitles(page);
  await expect(titles).toHaveCount(expectedInboxTitles.length);
  const inboxTitles = await titles.allTextContents();
  assert.deepEqual(inboxTitles, expectedInboxTitles);
  const profile = join(options.directory, "archive-extension-profile");
  await withToolbarFixture(
    profile,
    options.origin,
    {
      "/article": source,
      "/folder-story": folderArticle,
      "/tag-story": taggedArticle,
    },
    async (sender, url) => {
      const toolbar = await archiveFromToolbar(
        sender,
        url,
        credentials,
        options,
      );
      await checkDownloadedArchive(page, inboxTitles, url, options);
      await checkToolbarFolder(
        toolbar,
        page,
        new URL("/folder-story", url).href,
        options,
      );
      await checkToolbarTags(
        toolbar,
        page,
        new URL("/tag-story", url).href,
        options,
      );
    },
  );
}

async function checkDownloadedArchive(page, inboxTitles, archiveUrl, options) {
  const download = page.getByRole("button", { name: "Download articles" });
  await download.click();
  await expect(page.locator("#download-status")).toHaveText(
    "Available articles downloaded.",
  );
  await checkShelves(page, inboxTitles, archiveUrl);

  const context = page.context();
  await context.setOffline(true);
  try {
    const navigation = await page.reload();
    assert.ok(navigation.fromServiceWorker());
    await expect(page.locator("#session-status")).toHaveText(
      "Offline saved account " + options.owner,
    );
    await expect(download).toBeDisabled();
    await checkShelves(page, inboxTitles, archiveUrl);
  } finally {
    await context.setOffline(false);
  }
  console.log(
    "Installed toolbar recovered the Archive acknowledgement. The second reader reopened the archived text offline and retained the original Inbox article.",
  );
}
