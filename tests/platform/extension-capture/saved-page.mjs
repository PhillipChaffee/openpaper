import assert from "node:assert/strict";
import { browserTimeout, withinBrowserTimeout } from "./browser-timeout.mjs";
import { readStoredCaptures } from "./stored-state.mjs";
import { verifyToolbarLayout } from "./toolbar-layout.mjs";
import { openToolbarPopup } from "./toolbar-popup.mjs";

const title = "Oriole notes <em>field copy</em>";
const passage = "orbit 😀\n<b>ember</b>";
const prefix = "Lead & context.\n" + passage + "\nLater: ";
const body = prefix + passage + " after.";
const inputSuffix = "?draft=private-query#private-fragment";

export const selectedArticle = `<!doctype html>
  <title>Oriole notes &lt;em&gt;field copy&lt;/em&gt;</title>
  <article>
    <p>Lead &amp; context.</p>
    <p><span>orbit 😀</span><em>&lt;b&gt;ember&lt;/b&gt;</em></p>
    <p hidden>Hidden draft</p>
    <form><textarea>Unsubmitted draft</textarea></form>
    <p id="later"><span>Later: orbit 😀</span><em>&lt;b&gt;ember&lt;/b&gt; after.</em></p>
  </article>`;

export async function verifySavedPage(
  context,
  source,
  extensionId,
  articleUrl,
) {
  const sourceUrl = articleUrl + "/selected";
  await source.goto(sourceUrl + inputSuffix);
  await source.evaluate(() => {
    const range = document.createRange();
    range.setStart(
      document.querySelector("#later span").firstChild,
      "Later: ".length,
    );
    range.setEnd(
      document.querySelector("#later em").firstChild,
      "<b>ember</b>".length,
    );
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });

  const resultLink = "#capture-result a#read-saved-page";
  let receipt;
  let viewerUrl;
  const first = await openFromToolbar(
    context,
    source,
    extensionId,
    async (popup) => {
      await popup.click("#page");
      await popup.waitFor(() =>
        document
          .querySelector("output")
          .textContent.startsWith("Saved in extension library."),
      );
      const { published } = await popup.evaluate(readStoredCaptures);
      assert.equal(published.length, 2);
      const saved = published.find(
        ({ manifest }) => manifest.observed_url === sourceUrl,
      );
      assert.ok(saved, "Missing second published capture at the sanitized URL");
      assert.equal(saved.manifest.title, title);
      assert.equal(saved.text, body);
      const begin = Array.from(prefix).length;
      assert.deepEqual(saved.manifest.selections, [
        {
          quote: passage,
          range: [String(begin), String(begin + Array.from(passage).length)],
        },
      ]);
      receipt = saved.receipt;
      assert.equal(receipt.capture, saved.manifest.capture);
      assert.match(
        receipt.capture,
        /^capture:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u,
      );
      viewerUrl = `chrome-extension://${extensionId}/saved-page.html#${receipt.capture}`;
      await verifyLink(popup, resultLink, viewerUrl, "Read saved page", true);
      return { selector: resultLink, viewerUrl };
    },
  );
  assert.equal(source.url(), sourceUrl + inputSuffix);
  assert.equal(await source.title(), title);
  await verifyCopy(first, viewerUrl, sourceUrl);
  await first.locator("#saved-start").click();
  assert.equal(
    await first.evaluate(() => document.activeElement.id),
    "saved-title",
  );
  await first.locator("#saved-jump").click();
  assert.equal(
    await first.evaluate(() => document.activeElement.id),
    "saved-passage",
  );
  assert.equal(first.url(), viewerUrl);

  await first.close();
  const changedUrl = articleUrl + "?changed";
  await source.goto(changedUrl);
  assert.notEqual(await source.title(), title);
  const reopened = await openFromToolbar(
    context,
    source,
    extensionId,
    async (popup) => {
      await popup.click("#receipt-details summary");
      await popup.waitFor(
        () =>
          document.querySelectorAll("#receipt-details > #receipts > li")
            .length === 2,
      );
      const row = await popup.evaluate(
        (id) =>
          Array.from(
            document.querySelectorAll("#receipt-details > #receipts > li"),
          ).findIndex(
            (entry) =>
              entry.querySelector("span.receipt-id")?.textContent === id,
          ),
        receipt.item + " · " + receipt.destination.Local,
      );
      assert.ok(row >= 0, "Missing saved receipt ID and library");
      const selector = `#receipt-details > #receipts > li:nth-child(${row + 1}) a`;
      await verifyLink(popup, selector, viewerUrl, title, false);
      return { selector, viewerUrl };
    },
  );
  assert.equal(source.url(), changedUrl);
  await verifyCopy(reopened, viewerUrl, sourceUrl);
  await source.close();
  await context.setOffline(true);
  await reopened.reload();
  await verifyCopy(reopened, viewerUrl, sourceUrl);
  assert.equal(await reopened.evaluate(() => navigator.onLine), false);
  const grants = await withinBrowserTimeout(
    reopened.evaluate(() => chrome.permissions.getAll()),
    "permissions after offline reopen",
  );
  assert.deepEqual(grants.permissions.sort(), ["activeTab", "scripting"]);
  assert.deepEqual(grants.origins ?? [], []);
}

async function verifyLink(popup, selector, viewerUrl, label, exact) {
  // Opening Saved receipts can publish the row before its verified link label.
  await popup.waitFor(
    function visibleSavedLink({ selector, label }) {
      const anchor = document.querySelector(selector);
      return (
        anchor?.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        }) && anchor.innerText.includes(label)
      );
    },
    { selector, label },
  );
  const link = await popup.evaluate((selector) => {
    const anchor = document.querySelector(selector);
    return {
      href: anchor.href,
      target: anchor.target,
      rel: Array.from(anchor.relList).sort(),
    };
  }, selector);
  assert.equal(link.href, viewerUrl);
  assert.equal(link.target, "_blank");
  assert.deepEqual(link.rel, ["noopener", "noreferrer"]);
  const { role, name } = await popup.accessibleControl(selector);
  assert.equal(role, "link");
  if (exact) assert.equal(name, label);
  else assert.ok(name.includes(label), `Receipt link name: ${name}`);
}

async function openFromToolbar(context, source, extensionId, chooseLink) {
  const popup = await openToolbarPopup(context, source, extensionId);
  const sessionGone =
    /no session with given id|session with given id not found/iu;
  let opened = false;
  let inputError;
  try {
    // Startup can move the receipt summary after Chromium first exposes the target.
    await popup.waitFor(() => document.visibilityState === "visible");
    await verifyToolbarLayout(popup);
    const { selector, viewerUrl } = await chooseLink(popup);
    // A real tab switch can destroy the popup before its mouse-up acknowledgement.
    const [viewer] = await Promise.all([
      context.waitForEvent("page", { timeout: browserTimeout }),
      popup.click(selector).catch((error) => {
        if (
          !sessionGone.test(error.message) &&
          error.message !== "Timed out waiting for Input.dispatchMouseEvent"
        )
          throw error;
        inputError = error;
      }),
    ]);
    await viewer.waitForURL(viewerUrl);
    const active = await withinBrowserTimeout(
      viewer.evaluate(async () => {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        return tab?.url;
      }),
      "active saved-page tab",
    );
    assert.equal(active, viewerUrl);
    opened = true;
    return viewer;
  } finally {
    try {
      await popup.detach();
    } catch (error) {
      if (!opened || !sessionGone.test(error.message)) throw error;
      inputError = undefined;
    }
    // An input error is expected only when Chromium removed that session.
    if (inputError) throw inputError;
  }
}

async function verifyCopy(viewer, viewerUrl, sourceUrl) {
  await viewer.locator("#saved-article").waitFor({ state: "visible" });
  const copy = await viewer.evaluate(() => {
    const text = document.querySelector("#saved-text");
    const mark = text.querySelector("mark#saved-passage");
    const before = document.createRange();
    before.selectNodeContents(text);
    before.setEndBefore(mark);
    return {
      url: location.href,
      tabTitle: document.title,
      hasOpener: window.opener !== null,
      status: document.querySelector("#saved-status").textContent,
      title: document.querySelector("#saved-title").textContent,
      source: document.querySelector("#saved-source").textContent,
      body: text.textContent,
      preceding: before.toString(),
      passage: mark.textContent,
      focused: document.activeElement === mark,
      markup: document.querySelectorAll("#saved-title em, #saved-text b")
        .length,
    };
  });
  assert.deepEqual(copy, {
    url: viewerUrl,
    tabTitle: "Saved copy · Openpaper",
    hasOpener: false,
    status: "Saved on this device",
    title,
    source: new URL(sourceUrl).host,
    body,
    preceding: prefix,
    passage,
    focused: true,
    markup: 0,
  });
}
