// Prove the actual toolbar path using a second, disposable signed-in browser.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";
import {
  launchExtension,
  extensionWorker,
} from "../extension-capture/extension-browser.mjs";
import { withinBrowserTimeout } from "../extension-capture/browser-timeout.mjs";
import { openToolbarPopup } from "../extension-capture/toolbar-popup.mjs";
import { verifyToolbarLayout } from "../extension-capture/toolbar-layout.mjs";

function articleHtml(source) {
  const text = source.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  return (
    "<title>" +
    source.title +
    "</title><article><p>" +
    text +
    "</p><form>Form contents</form><p hidden>Hidden text</p></article>"
  );
}

function articleServer(sources) {
  return createServer((request, response) => {
    response.setHeader("Content-Type", "text/html;charset=utf-8");
    const [path, query] = request.url.split("?", 2);
    const source = sources[path];
    if (query !== undefined && source) response.end(articleHtml(source));
    else
      response.end("<title>Another page</title><article>Do not send</article>");
  });
}

async function signIn(reader, credentials, { origin, device, owner }) {
  await reader.goto(origin);
  await expect(reader.locator("#session-status")).toHaveText("Signed out.");
  await expect(reader.locator("#extension-receiver")).toHaveCount(0);
  await reader.getByLabel("Username").fill(credentials.username);
  await reader.getByLabel("Password").fill(credentials.password);
  const [login] = await Promise.all([
    reader.waitForResponse(origin + "/v1/login"),
    reader.getByRole("button", { name: "Sign in", exact: true }).click(),
  ]);
  assert.equal(login.status(), 200);
  assert.notEqual((await login.json()).device, device);
  await expect(reader.locator("#session-status")).toHaveText(
    "Signed in as " + owner,
  );
  const toggle = reader.locator("#extension-receiver button");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
}

export async function usePopup(sender, page, id, action) {
  const popup = await openToolbarPopup(sender, page, id);
  try {
    await verifyToolbarLayout(popup);
    return await action(popup);
  } finally {
    await popup.detach();
  }
}

async function link(popup, { origin, owner }) {
  await popup.click("#reader-link");
  await popup.waitFor(
    () => document.querySelector("#reader-link").textContent === "Confirm link",
  );
  assert.equal(
    await popup.evaluate(
      () => document.querySelector("#reader-target").textContent,
    ),
    origin + " · " + owner,
  );
  await popup.click("#reader-link");
  await popup.waitFor(() =>
    document.querySelector("#reader-message").textContent.startsWith("Linked."),
  );
}

async function beginSend(popup) {
  await popup.click("#reader-send");
  await popup.waitFor(() =>
    document
      .querySelector("#reader-message")
      .textContent.startsWith("Save not confirmed"),
  );
  assert.equal(
    await popup.evaluate(
      () => document.querySelector("#reader-send").textContent,
    ),
    "Retry send",
  );
}

async function retry(popup, source, { reader, post, sent, first }) {
  const target = await popup.evaluate(
    () => document.querySelector("#reader-target").textContent,
  );
  assert.ok(target.includes(source.title), "Retry names the original article");
  assert.equal(sent.length, 1, "Opening the popup must not transmit a draft");
  const [reply] = await Promise.all([
    reader.waitForResponse(post),
    popup.click("#reader-send"),
  ]);
  assert.equal(reply.status(), 200);
  assert.equal(sent.length, 2);
  assert.deepEqual(
    sent[1],
    sent[0],
    "The new tab must not replace the frozen article",
  );
  assert.deepEqual(
    await reply.body(),
    first,
    "The server returned the same receipt",
  );
  await popup.waitFor(
    () =>
      document.querySelector("#reader-message").textContent ===
      "Saved to your reader.",
  );
  assert.equal(
    await popup.evaluate(
      () => document.querySelector("#reader-send").textContent,
    ),
    "Send page text to reader",
  );
  await checkToolbarPermissions(popup);
}

export async function checkToolbarPermissions(popup) {
  const permissions = await popup.evaluate(() => chrome.permissions.getAll());
  assert.deepEqual(permissions.origins ?? [], []);
  assert.deepEqual(permissions.permissions.sort(), ["activeTab", "scripting"]);
}

// Any staged local or linked copy advances its extension storage generation,
// even when a fast replay clears the pending article before we inspect it.
export async function extensionRevisions() {
  const { openLibrary } = await import("./client.js");
  const { db } = await openLibrary();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("revisions");
      const revisions = tx.objectStore("revisions").getAll();
      tx.oncomplete = () => resolve(revisions.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function rejectReaderCapture(popup) {
  const before = await popup.evaluate(extensionRevisions);
  await popup.click("#reader-send");
  await popup.waitFor(() =>
    document
      .querySelector("#reader-message")
      .textContent.includes("Open the original article"),
  );
  await popup.click("#page");
  await popup.waitFor(() =>
    document
      .querySelector("output")
      .textContent.includes("Open the original article"),
  );
  assert.deepEqual(await popup.evaluate(extensionRevisions), before);
}

async function checkSecondReader(sender, extension, origin, source) {
  const second = await withinBrowserTimeout(sender.newPage(), "second reader");
  await second.goto(origin);
  const articles = second.locator("#offline-articles");
  await expect(articles).toContainText("1 confirmed article.");
  await articles.getByRole("button", { name: source.title }).click();
  const body = articles.locator(".article-text");
  await expect(body).toHaveText(source.text);
  await body.evaluate((node) => {
    node.focus();
    node.scrollIntoView({ block: "center" });
    document
      .getSelection()
      .setBaseAndExtent(node.firstChild, 0, node.firstChild, 9);
  });
  const button = (name) => second.getByRole("button", { name, exact: true });
  await button("Highlight selection").click();
  const panel = second.locator(".article-highlights");
  await panel.locator(":scope > summary").click();
  await button("Add note").click();
  const note = "Synthetic saved note in the second reader";
  const editor = panel.getByRole("textbox", { name: "Note", exact: true });
  await editor.fill(note);
  await button("Save note").click();
  const saved = panel.locator(":scope > ol .article-highlight-note");
  await expect(saved).toHaveText(note);
  await button("Edit note").click();
  const draft = "Synthetic unsaved revision";
  await editor.fill(draft);
  await saved.evaluate((node) =>
    document.getSelection().selectAllChildren(node),
  );
  await expect(saved).toBeVisible();
  assert.equal(
    await second.evaluate(() => document.getSelection().toString()),
    note,
  );
  await usePopup(sender, second, extension, rejectReaderCapture);
  await expect(editor).toHaveValue(draft);
  await second.close();
}

export async function linkToolbar(sender, credentials, options) {
  const worker = await extensionWorker(sender);
  const extension = await withinBrowserTimeout(
    worker.evaluate(() => chrome.runtime.id),
    "installed extension ID",
  );
  const reader = await withinBrowserTimeout(sender.newPage(), "sending reader");
  await signIn(reader, credentials, options);
  await usePopup(sender, reader, extension, (popup) => link(popup, options));
  return { reader, extension };
}

async function exercise(sender, credentials, source, url, options) {
  const sent = [];
  const post = options.origin + "/v1/captures";
  sender.on("request", (request) => {
    if (request.url() === post) sent.push(request.postDataBuffer());
  });
  const { reader, extension } = await linkToolbar(sender, credentials, options);
  const page = await withinBrowserTimeout(sender.newPage(), "article");
  await page.goto(url + "?synthetic=omitted#fragment");
  assert.equal(sent.length, 0);
  await usePopup(sender, page, extension, beginSend);
  const first = options.loss.first();
  const other = await withinBrowserTimeout(
    sender.newPage(),
    "alternate article",
  );
  await other.goto(new URL("/other", url).href);
  await usePopup(sender, other, extension, (popup) =>
    retry(popup, source, { reader, post, sent, first }),
  );
  await expect(reader.locator("#offline-articles")).toContainText(
    "1 confirmed article.",
  );
  await checkSecondReader(sender, extension, options.origin, source);
  assert.equal(sent.length, 2, "A reader tab cannot be sent as an article");
  await reader.bringToFront();
  const toggle = reader.locator("#extension-receiver button");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await usePopup(sender, other, extension, async (popup) => {
    await beginSend(popup);
    assert.equal(
      sent.length,
      2,
      "The stopped reader cannot receive a new article",
    );
    await popup.click("#reader-stop summary");
    await popup.click("#reader-remove");
    await popup.waitFor(
      () =>
        document.querySelector("#reader-message").textContent ===
        "Pending copy removed.",
    );
  });
  assert.equal(sent.length, 2);
  return JSON.parse(first.toString("utf8")).payload.Receipt.item;
}

export async function sendFromToolbar(credentials, source, options) {
  const profile = join(options.directory, "extension-profile");
  return withToolbarFixture(
    profile,
    options.origin,
    { "/article": source },
    async (sender, url) => {
      const id = await exercise(sender, credentials, source, url, options);
      return { id, url };
    },
  );
}

export async function withToolbarFixture(profile, serviceOrigin, sources, run) {
  const server = articleServer(sources);
  let sender;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const url = origin + "/article";
    sender = await launchExtension(profile, [serviceOrigin, origin]);
    return await run(sender, url);
  } finally {
    try {
      await sender?.close();
    } finally {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    }
  }
}
