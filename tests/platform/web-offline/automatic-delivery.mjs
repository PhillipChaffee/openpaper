import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

export async function subscribeAndDisconnect({
  page,
  context,
  refresh,
  articles,
  download,
  origin,
}) {
  await page.setViewportSize({ width: 360, height: 780 });
  const firstCheck = page.waitForResponse(origin + "/v2/changes");
  await refresh.check();
  assert.equal((await firstCheck).status(), 200);
  await expect(download).toBeEnabled();
  await expect(page.locator("#download-status")).toHaveText(
    "Available articles downloaded.",
  );
  await expect(articles).toContainText("0 confirmed articles.");
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await context.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
}

export async function reconnect({ page, origin, context }) {
  const nextCheck = page.waitForResponse(origin + "/v2/changes");
  await context.setOffline(false);
  assert.equal((await nextCheck).status(), 200);
}

export async function readAfterCheck({
  page,
  origin,
  download,
  articles,
  article,
}) {
  await expect(download).toBeEnabled();
  const followUp = page.waitForResponse(origin + "/v2/changes");
  await page.clock.fastForward(31_000);
  const unchanged = await followUp;
  assert.equal(unchanged.status(), 200);
  assert.deepEqual((await unchanged.json()).events, []);
  await expect(download).toBeEnabled();
  await expect(articles.locator(".article-text")).toBeVisible();
  assert.equal(
    await articles.locator(".article-text").textContent(),
    article.text,
  );
}

export async function verifyOptOut({
  page,
  context,
  refresh,
  articles,
  download,
  feeds,
}) {
  await expect(refresh).toBeChecked();
  await expect(articles).toContainText("1 confirmed article.");
  await refresh.uncheck();
  await page.reload();
  await expect(download).toBeEnabled();
  await expect(refresh).not.toBeChecked();
  await expect(articles).toContainText("1 confirmed article.");
  const settled = feeds.length;
  await page.clock.fastForward(90_000);
  await context.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await context.setOffline(false);
  await page.waitForFunction(() => navigator.onLine);
  await page.clock.fastForward(31_000);
  assert.equal(feeds.length, settled, "Opting out stops all automatic checks");
  console.log(
    "A second reader automatically downloaded the saved article on reconnect, retained the choice across reload and honored opt-out.",
  );
}

// Reject a single change-feed request, then stall its session recheck mid-JSON.
export function rejectAndStall() {
  let phase;
  return {
    intercept(request, response) {
      if (phase === "reject" && request.url === "/v2/changes") {
        phase = "stall";
        response.writeHead(401).end();
        return true;
      }
      if (phase === "stall" && request.url === "/v1/session") {
        phase = "stalled";
        response.writeHead(200, {
          "Content-Type": "application/json",
          "X-Test": "stall",
        });
        response.write("{");
        return true;
      }
      return false;
    },
    async verify(page, refresh) {
      phase = "reject";
      const stalled = page.waitForResponse(
        (response) => response.headers()["x-test"] === "stall",
      );
      await refresh.check();
      await stalled;
      assert.equal(phase, "stalled");
      await expect(page.locator("#offline-articles")).toHaveCount(0);
      await page.clock.fastForward(15_001);
      await expect(page.locator("#session-status")).toContainText(
        "Session verification timed out",
        { timeout: 2000 },
      );
      await expect(page.locator("#session-login")).toBeVisible();
      await expect(page.locator("#offline-articles")).toHaveCount(0);
      await expect(page.locator("#session-logout")).toBeHidden();
      console.log(
        "Rejected refresh and stalled recheck recovered to sign-in without exposing the saved account.",
      );
    },
  };
}
