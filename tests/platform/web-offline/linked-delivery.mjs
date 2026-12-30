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

function articleServer(source) {
  const text = source.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  const fixture =
    "<title>" +
    source.title +
    "</title><article><p>" +
    text +
    "</p><form>Form contents</form><p hidden>Hidden text</p></article>";
  return createServer((request, response) => {
    response.setHeader("Content-Type", "text/html;charset=utf-8");
    if (request.url.startsWith("/article?")) response.end(fixture);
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

async function usePopup(sender, page, id, action) {
  const popup = await openToolbarPopup(sender, page, id);
  try {
    await popup.waitFor(
      () => document.querySelector("#reader-link")?.disabled === false,
    );
    const size = await popup.evaluate(() => ({
      width: innerWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.ok(
      size.width >= 280 && size.scroll <= size.width,
      JSON.stringify(size),
    );
    return await action(popup);
  } catch (error) {
    const status = await popup.evaluate(
      () => document.querySelector("#reader-message")?.textContent,
    );
    throw new Error("Toolbar status: " + status, { cause: error });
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
  const permissions = await popup.evaluate(() => chrome.permissions.getAll());
  assert.deepEqual(permissions.origins ?? [], []);
  assert.deepEqual(permissions.permissions.sort(), ["activeTab", "scripting"]);
}

async function exercise(sender, credentials, source, url, options) {
  const worker = await extensionWorker(sender);
  const extension = await withinBrowserTimeout(
    worker.evaluate(() => chrome.runtime.id),
    "installed extension ID",
  );
  const reader = await withinBrowserTimeout(sender.newPage(), "sending reader");
  const sent = [];
  const post = options.origin + "/v1/captures";
  reader.on("request", (request) => {
    if (request.url() === post) sent.push(request.postDataBuffer());
  });
  await signIn(reader, credentials, options);
  await usePopup(sender, reader, extension, (popup) => link(popup, options));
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
  const server = articleServer(source);
  let sender;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const url = origin + "/article";
    sender = await launchExtension(
      join(options.directory, "extension-profile"),
      [options.origin, origin],
    );
    const id = await exercise(sender, credentials, source, url, options);
    return { id, url };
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
