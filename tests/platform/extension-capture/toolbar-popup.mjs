import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// The default action creates a browser popup target outside Playwright's page list.
export async function openToolbarPopup(context, page, extensionId) {
  await page.bringToFront();
  const browser = await context.browser().newBrowserCDPSession();
  const pageSession = await context.newCDPSession(page);
  const { targetInfo } = await pageSession.send("Target.getTargetInfo");
  await pageSession.detach();
  const targets = async () =>
    (
      await browser.send("Target.getTargets", { filter: [{ exclude: false }] })
    ).targetInfos.filter(
      (target) => target.browserContextId === targetInfo.browserContextId,
    );

  try {
    const tabs = (await targets()).filter(
      (target) =>
        target.type === "tab" &&
        target.url === page.url() &&
        target.embedderData?.tabActive,
    );
    assert.equal(tabs.length, 1, "Expected one active synthetic tab");
    const popupUrl = `chrome-extension://${extensionId}/popup.html`;
    assert.equal(
      (await targets()).some(
        (target) => target.type === "page" && target.url === popupUrl,
      ),
      false,
      "Default action must create the popup",
    );
    await browser.send("Extensions.triggerAction", {
      id: extensionId,
      targetId: tabs[0].targetId,
    });
    const popup = await waitFor(
      async () =>
        (await targets()).find(
          (target) => target.type === "page" && target.url === popupUrl,
        ),
      "extension default-action popup",
    );
    const { sessionId } = await browser.send("Target.attachToTarget", {
      targetId: popup.targetId,
      flatten: false,
    });
    return popupInteraction(browser, sessionId);
  } catch (error) {
    await browser.detach();
    throw error;
  }
}

async function waitFor(check, description) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  throw new Error("Timed out waiting for " + description);
}

function popupInteraction(browser, sessionId) {
  let sequence = 0;
  // Dispatch publicly documented child-target commands through the browser CDP session.
  async function send(method, params = {}) {
    const id = ++sequence;
    let timeout;
    let receive;
    const reply = new Promise((resolve, reject) => {
      receive = ({ sessionId: source, message }) => {
        if (source !== sessionId) return;
        const response = JSON.parse(message);
        if (response.id !== id) return;
        if (response.error) reject(new Error(response.error.message));
        else resolve(response.result);
      };
      browser.on("Target.receivedMessageFromTarget", receive);
      timeout = setTimeout(
        () => reject(new Error("Timed out waiting for " + method)),
        10000,
      );
    });
    try {
      const [, result] = await Promise.all([
        browser.send("Target.sendMessageToTarget", {
          sessionId,
          message: JSON.stringify({ id, method, params }),
        }),
        reply,
      ]);
      return result;
    } finally {
      clearTimeout(timeout);
      browser.off("Target.receivedMessageFromTarget", receive);
    }
  }

  async function evaluate(fn, arg) {
    const result = await send("Runtime.evaluate", {
      expression: `(${fn.toString()})(${JSON.stringify(arg)})`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text,
      );
    return result.result.value;
  }

  async function click(selector) {
    const point = await waitFor(
      () =>
        evaluate((selector) => {
          const element = document.querySelector(selector);
          if (!element || element.disabled || !element.checkVisibility())
            return;
          element.scrollIntoView({ block: "center" });
          const rect = element.getBoundingClientRect();
          const x = rect.x + rect.width / 2;
          const y = rect.y + rect.height / 2;
          if (element.contains(document.elementFromPoint(x, y)))
            return { x, y };
        }, selector),
      selector,
    );
    for (const type of ["mousePressed", "mouseReleased"])
      await send("Input.dispatchMouseEvent", {
        type,
        ...point,
        button: "left",
        clickCount: 1,
      });
  }

  return {
    evaluate,
    click,
    waitFor: (fn, arg) => waitFor(() => evaluate(fn, arg), fn.toString()),
    async fill(selector, text) {
      await click(selector);
      await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        commands: ["selectAll"],
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
      });
      await send("Input.insertText", { text });
    },
    async detach() {
      try {
        await browser.send("Target.detachFromTarget", { sessionId });
      } finally {
        await browser.detach();
      }
    },
  };
}
