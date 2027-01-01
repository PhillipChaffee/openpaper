import assert from "node:assert/strict";
import { browserTimeout, withinBrowserTimeout } from "./browser-timeout.mjs";
import { savePassageNote, verifyOfflinePassageNote } from "./saved-note.mjs";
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
  let savedState;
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
      savedState = await popup.evaluate(readStoredCaptures);
      const { published } = savedState;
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

  await savePassageNote(first, source);
  assert.equal(first.url(), viewerUrl);
  await first.close();
  await source.reload();
  await verifyLivePassage(
    context,
    source,
    extensionId,
    receipt,
    viewerUrl,
    sourceUrl,
    savedState,
  );
  const changedUrl = articleUrl + "?changed";
  await source.goto(changedUrl);
  assert.notEqual(await source.title(), title);
  const reopened = await openFromToolbar(
    context,
    source,
    extensionId,
    async (popup) => {
      const row = await openReceiptRow(popup, receipt, viewerUrl);
      const selector = row + " a";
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
  await verifyOfflinePassageNote(reopened);
  assert.equal(reopened.url(), viewerUrl);
  const grants = await withinBrowserTimeout(
    reopened.evaluate(() => chrome.permissions.getAll()),
    "permissions after offline reopen",
  );
  assert.deepEqual(grants.permissions.sort(), ["activeTab", "scripting"]);
  assert.deepEqual(grants.origins ?? [], []);
}

async function openReceiptRow(popup, receipt, viewerUrl) {
  await popup.click("#receipt-details summary");
  return popup.waitFor(
    function savedReceiptRow({ id, viewerUrl, title }) {
      const selectors = "#receipt-details > #receipts > li";
      const rows = Array.from(document.querySelectorAll(selectors));
      if (rows.length !== 2) return;
      const index = rows.findIndex((entry) => {
        const link = entry.querySelector("a");
        return (
          entry.querySelector("span.receipt-id")?.textContent === id &&
          link?.href === viewerUrl &&
          link.innerText.includes(title) &&
          link.checkVisibility({
            opacityProperty: true,
            visibilityProperty: true,
          })
        );
      });
      return index >= 0 && `${selectors}:nth-child(${index + 1})`;
    },
    { id: receipt.item + " · " + receipt.destination.Local, viewerUrl, title },
  );
}

async function verifyLivePassage(
  context,
  source,
  extensionId,
  receipt,
  viewerUrl,
  sourceUrl,
  savedState,
) {
  const original = await source.evaluate(pageState);
  assert.equal(original.selection.rangeCount, 0, "Reload must clear selection");
  const requests = [];
  const navigations = [];
  const request = (event) => {
    if (/^https?:/u.test(event.url())) requests.push(event.url());
  };
  const navigation = (frame) => navigations.push(frame.url());
  context.on("request", request);
  source.on("framenavigated", navigation);
  let viewer;
  try {
    viewer = await openFromToolbar(
      context,
      source,
      extensionId,
      async (popup) => {
        const row = await openReceiptRow(popup, receipt, viewerUrl);
        const link = row + " a";
        await verifyLink(popup, link, viewerUrl, title, false);
        assert.deepEqual(await popup.evaluate(readStoredCaptures), savedState);
        const button = await popup.waitFor(function selectOnThisPage(selector) {
          const receiptRow = document.querySelector(selector);
          const matches = Array.from(
            receiptRow.querySelectorAll("button"),
          ).filter(
            (action) =>
              action.checkVisibility({
                opacityProperty: true,
                visibilityProperty: true,
              }) && action.innerText.trim() === "Select on this page",
          );
          if (!matches.length) return;
          if (matches.length !== 1)
            throw new Error("Duplicate passage actions in receipt");
          // Use the matched element's position without modifying the popup DOM.
          let path = "";
          for (
            let node = matches[0];
            node !== receiptRow;
            node = node.parentElement
          ) {
            const index = Array.from(node.parentElement.children).indexOf(node);
            path = ` > :nth-child(${index + 1})${path}`;
          }
          return selector + path;
        }, row);
        const consent =
          /^(?:This|The) (?:site|website) can (?:see|read) your selection\.$/iu;
        const disclosure = await popup.evaluate(renderedMessage, {
          selector: button,
          describedBy: true,
        });
        assert.match(disclosure, consent);
        const control = await popup.accessibleControl(button, {
          description: true,
        });
        assert.equal(control.role, "button");
        assert.equal(control.name, "Select on this page");
        assert.match(control.description, consent);

        const actionRows = await popup.evaluate(() =>
          Array.from(
            document.querySelectorAll("#receipt-details > #receipts > li"),
            (entry, index) =>
              Array.from(entry.querySelectorAll("button")).some(
                (button) =>
                  button.checkVisibility({
                    opacityProperty: true,
                    visibilityProperty: true,
                  }) && button.innerText.trim() === "Select on this page",
              ) && `#receipt-details > #receipts > li:nth-child(${index + 1})`,
          ).filter(Boolean),
        );
        assert.ok(actionRows.includes(row));
        for (const actionRow of actionRows) {
          const inlineStatus = await popup.accessibleControl(
            actionRow + " :is([role=status], output)",
            { status: true },
          );
          assert.equal(inlineStatus.role, "status");
          assert.match(inlineStatus.live, /^(?:polite|assertive)$/u);
        }
        const status = row + " :is([role=status], output)";
        const success =
          /^(?:Passage selected|Selection restored|Selected passage) on this page\.$/u;
        const refusal =
          /^(?:(?:Couldn['’]t|Could not|Cannot|Unable to) select (?:this|the) passage|(?:This|The) (?:passage|page) (?:has changed|no longer matches))\.\s+(?:Open|Read|Return to|Try).*(?:article|saved copy).*$/iu;
        const previousStatus = await popup.evaluate(
          (selector) => document.querySelector(selector).innerText.trim(),
          status,
        );
        assert.doesNotMatch(previousStatus, success);

        assert.deepEqual(await source.evaluate(pageState), original);
        await popup.click(button);
        const restored = await verifyStatus(popup, status, success);
        const expected = {
          ...original,
          selection: {
            rangeCount: 1,
            text: "orbit 😀<b>ember</b>",
            startElement: "SPAN",
            startParent: "later",
            startOffset: "Later: ".length,
            startIsText: true,
            endElement: "EM",
            endParent: "later",
            endOffset: "<b>ember</b>".length,
            endIsText: true,
          },
        };
        assert.deepEqual(await source.evaluate(pageState), expected);
        await source.evaluate(() => getSelection().removeAllRanges());
        await popup.click(button);
        await source.waitForFunction(() => getSelection().rangeCount === 1);
        assert.deepEqual(await source.evaluate(pageState), expected);

        await verifyStatus(popup, status, success);

        // The projected words remain identical when a whitespace-only node appears.
        const spacedText = await source.evaluate(() => {
          const later = document.querySelector("#later");
          later.querySelector("em").before(" ");
          const prior = document.querySelector("article p").firstChild;
          getSelection().setBaseAndExtent(prior, 0, prior, 4);
          return later.innerText;
        });
        assert.equal(spacedText, "Later: orbit 😀 <b>ember</b> after.");
        const spaced = await source.evaluate(pageState);
        assert.equal(spaced.selection.text, "Lead");
        await popup.click(button);
        await verifyStatus(popup, status, refusal);
        assert.deepEqual(await source.evaluate(pageState), spaced);
        await source.evaluate(() => {
          document.querySelector("#later em").previousSibling.remove();
        });
        await popup.click(button);
        await verifyStatus(popup, status, success);
        assert.deepEqual(await source.evaluate(pageState), expected);

        // Change the second occurrence while leaving the first intact.
        await source.evaluate(() => {
          document.querySelector("#later em").firstChild.data = "revised text.";
          const text = document.querySelector("article p").firstChild;
          getSelection().setBaseAndExtent(text, 0, text, 4);
        });
        const stale = await source.evaluate(pageState);
        await popup.click(button);
        const failed = await verifyStatus(popup, status, refusal);
        assert.notEqual(failed, restored);
        assert.deepEqual(await source.evaluate(pageState), stale);
        assert.deepEqual(await popup.evaluate(readStoredCaptures), savedState);
        const grants = await popup.evaluate(() => chrome.permissions.getAll());
        assert.deepEqual(grants.permissions.sort(), ["activeTab", "scripting"]);
        assert.deepEqual(grants.origins ?? [], []);
        await verifyLink(popup, link, viewerUrl, title, false);
        return { selector: link, viewerUrl };
      },
    );
    assert.deepEqual(requests, [], "Live passage must make no HTTP requests");
    assert.deepEqual(navigations, [], "Live passage must not navigate");
    await verifyCopy(viewer, viewerUrl, sourceUrl);
  } finally {
    context.off("request", request);
    source.off("framenavigated", navigation);
    await viewer?.close();
  }
}

async function verifyStatus(popup, selector, expected) {
  const text = await popup.waitFor(renderedMessage, {
    selector,
    pattern: expected.source,
    flags: expected.flags,
  });
  const state = await popup.accessibleControl(selector, { status: true });
  assert.equal(state.role, "status");
  assert.match(state.live, /^(?:polite|assertive)$/u);
  assert.equal(
    state.text.replace(/\s+/gu, " ").trim(),
    text.replace(/\s+/gu, " ").trim(),
  );
  return text;
}

function renderedMessage({ selector, describedBy, pattern, flags }) {
  const control = document.querySelector(selector);
  if (!control) return;
  const messages = describedBy
    ? (control.getAttribute("aria-describedby") ?? "")
        .split(/\s+/u)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
    : [control];
  const text = [];
  for (const message of messages) {
    text.push(" ");
    const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (
        !parent?.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        })
      )
        continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (
        Array.from(range.getClientRects()).some(
          ({ width, height }) => width > 0 && height > 0,
        )
      )
        text.push(node.data);
    }
  }
  const rendered = text.join("").replace(/\s+/gu, " ").trim();
  return pattern
    ? new RegExp(pattern, flags).test(rendered) && rendered
    : rendered;
}

function pageState() {
  const selection = getSelection();
  const range = selection.rangeCount ? selection.getRangeAt(0) : null;
  return {
    url: location.href,
    markup: document.documentElement.outerHTML,
    selection: range
      ? {
          rangeCount: selection.rangeCount,
          text: selection.toString(),
          startElement: range.startContainer.parentElement.tagName,
          startParent: range.startContainer.parentElement.parentElement.id,
          startOffset: range.startOffset,
          startIsText: range.startContainer.nodeType === Node.TEXT_NODE,
          endElement: range.endContainer.parentElement.tagName,
          endParent: range.endContainer.parentElement.parentElement.id,
          endOffset: range.endOffset,
          endIsText: range.endContainer.nodeType === Node.TEXT_NODE,
        }
      : { rangeCount: 0 },
  };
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
