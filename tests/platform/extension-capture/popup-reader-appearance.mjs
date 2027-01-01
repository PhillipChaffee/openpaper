// Render the packaged controller against an actual persisted synthetic link and queue.
import assert from "node:assert/strict";

const uuid = "11111111-1111-4111-8111-111111111111";
const identity = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};

export async function verifyReaderPresentation(page) {
  for (const [origin, title, long] of [
    ["http://127.0.0.1:1234", "Synthetic title", false],
    [
      "https://" +
        ["a", "b", "c"].map((letter) => letter.repeat(63)).join(".") +
        ".example",
      "Longword".repeat(45),
      true,
    ],
  ]) {
    const context = await page.context().browser().newContext();
    try {
      const popup = await context.newPage();
      await popup.addInitScript(
        ({ title, invitation }) => {
          // The linked tab exposes its invitation but returns no receipt for delivery.
          window.browser = {
            tabs: { query: async () => [{ id: 2 }] },
            scripting: {
              executeScript: async ({ target, args }) => {
                if (target.tabId === 1) {
                  const probe =
                    args?.length === 1 &&
                    Number.isSafeInteger(args[0]) &&
                    args[0] > 0;
                  return probe ? [{ result: invitation }] : [];
                }
                if (target.tabId !== 2) return [];
                return [
                  {
                    result: {
                      title,
                      text: "Synthetic text",
                      url: location.origin + "/article",
                      selections: [],
                    },
                  },
                ];
              },
            },
          };
        },
        {
          title,
          invitation: {
            origin,
            marker: JSON.stringify({ nonce: uuid, identity }),
          },
        },
      );
      await popup.goto(new URL("/", page.url()).href);
      await popup.evaluate(
        async ({ origin, identity, nonce }) => {
          const { openLibrary } = await import("./client.js");
          const { setReaderLink } = await import("./extension-reader-link.js");
          const { db } = await openLibrary();
          try {
            await setReaderLink(db, 0, {
              origin,
              identity,
              nonce,
              tabId: 1,
              marker: JSON.stringify({ nonce, identity }),
            });
          } finally {
            db.close();
          }
        },
        { origin, identity, nonce: uuid },
      );
      for (const pending of [false, true]) {
        for (const colorScheme of ["light", "dark"]) {
          for (const width of [320, 390, 400]) {
            await popup.setViewportSize({ width, height: 498 });
            await popup.emulateMedia({ colorScheme });
            await popup.goto(page.url());
            await popup.waitForFunction(
              () =>
                (!document.querySelector("#reader-link").disabled ||
                  document.querySelector("#reader-message").textContent.length >
                    0) &&
                !document.querySelector("#page").disabled,
              undefined,
              { timeout: 5000 },
            );
            assert.equal(
              await popup.locator("#reader-send").isEnabled(),
              true,
              `link ${long} pending ${pending} ${width} ${colorScheme}: ${await popup.locator("#reader-message").textContent()}`,
            );
            assert.equal(
              await popup.evaluate(() => scrollY),
              0,
              "Opening does not scroll",
            );
            const target =
              origin +
              " · " +
              identity.account +
              (pending ? " — Pending article “" + title + "”" : "");
            assert.equal(
              await popup.locator("#reader-target").textContent(),
              target,
            );
            assert.equal(
              await popup.locator("#reader-send").textContent(),
              pending ? "Retry send" : "Send page text to reader",
            );
            assert.equal(
              await popup.evaluate(
                () => document.documentElement.scrollWidth <= innerWidth,
              ),
              true,
            );
            assert.ok(
              await inViewport(popup, "#reader-code"),
              "Linked library code is visible on open",
            );
            assert.equal(
              await popup.locator("#reader-code").getAttribute("title"),
              identity.library,
            );
            assert.equal(
              await popup.locator("#reader-archive").isVisible(),
              !pending,
            );
            if (!long && !pending)
              assert.ok(
                await inViewport(popup, "#reader-archive"),
                "Fresh Archive fits the initial viewport",
              );
            if (!long) {
              assert.equal(
                await inViewport(popup, "#reader-send"),
                true,
                `${width} ${colorScheme}: linked action must be visible`,
              );
            }
            await popup.locator("#page").focus();
            await popup.keyboard.press("Tab");
            assert.equal(
              await popup
                .locator("#reader-send")
                .evaluate((element) => element === document.activeElement),
              true,
            );
            assert.equal(
              await inViewport(popup, "#reader-send"),
              true,
              "Keyboard reaches the full send button",
            );
            if (!pending) {
              await popup.keyboard.press("Tab");
              assert.equal(
                await popup.locator(":focus").getAttribute("id"),
                "reader-archive",
              );
              assert.ok(
                await inViewport(popup, "#reader-archive"),
                "Keyboard reaches the full Archive button",
              );
              await popup.keyboard.press("Shift+Tab");
            }
            if (pending) {
              await popup.keyboard.press("Enter");
              await popup.waitForFunction(
                () =>
                  !document.querySelector("#reader-send").disabled &&
                  document
                    .querySelector("#reader-message")
                    .textContent.startsWith("Save not confirmed."),
              );
              assert.equal(
                await inViewport(popup, "#reader-message"),
                true,
                "The linked result is visible after retry",
              );
              assert.equal(
                await popup.locator("#reader-target").textContent(),
                target,
              );
            }
          }
        }
        if (!pending) {
          await popup.keyboard.press("Enter");
          await popup.waitForFunction(
            () =>
              document.querySelector("#reader-send").textContent ===
              "Retry send",
          );
        }
      }
    } finally {
      await context.close();
    }
  }
}

async function inViewport(page, selector) {
  return page.locator(selector).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return rect.top >= 0 && rect.height > 0 && rect.bottom <= innerHeight;
  });
}
