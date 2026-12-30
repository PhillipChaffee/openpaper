import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const assignment = "/v2/favorites/set";
const preferences = "/v2/favorites/";

// Forward every request to the real service. Withhold only an explicitly armed
// successful assignment reply, after the upstream body is complete.
export function holdFavoriteReply() {
  let count = 0;
  let active = 0;
  let waiting;
  return {
    observe(req, res) {
      active++;
      res.once("close", () => {
        active--;
      });
      if (
        req.url === "/v1/capabilities" ||
        (req.method === "POST" && req.url.startsWith(preferences))
      )
        count++;
    },
    count: () => count,
    idle: () => active === 0,
    hold() {
      assert.equal(waiting, undefined);
      let received = false;
      let release;
      const released = new Promise((resolve) => {
        release = resolve;
      });
      waiting = {
        received: () => {
          received = true;
        },
        released,
      };
      return { arrived: () => received, release };
    },
    intercept(req, res, reply) {
      if (
        !waiting ||
        req.method !== "POST" ||
        req.url !== assignment ||
        reply.statusCode !== 200
      )
        return false;
      const { received, released } = waiting;
      waiting = undefined;
      const parts = [];
      reply.on("data", (part) => parts.push(part));
      reply.on("end", async () => {
        received();
        await released;
        res
          .writeHead(reply.statusCode, reply.headers)
          .end(Buffer.concat(parts));
      });
      return true;
    },
  };
}

function library(page, article) {
  const articles = page.locator("#offline-articles");
  return {
    sync: page.getByRole("checkbox", { name: "Sync favorites", exact: true }),
    status: page.locator("#favorites-status"),
    refresh: page.getByRole("button", { name: "Download articles" }),
    toggle: articles.locator(".folio-favorite"),
    shelf: articles.getByRole("button", { name: "Favorites", exact: true }),
    row: articles.getByRole("button", { name: new RegExp(article.title, "u") }),
    async open() {
      await this.row.click();
      await this.reading();
    },
    async reading() {
      await expect(
        articles.getByRole("heading", { name: article.title, exact: true }),
      ).toBeVisible();
      assert.equal(
        await articles.locator(".article-text").textContent(),
        article.text,
      );
    },
    async pressed(value) {
      await expect(this.toggle).toHaveAttribute("aria-pressed", String(value));
      await this.reading();
    },
    async checkShelf(value) {
      await articles.getByRole("button", { name: /Back to articles/u }).click();
      await this.shelf.click();
      if (value) {
        await expect(this.row).toBeVisible();
        await this.open();
      } else {
        await expect(this.row).toBeHidden();
        await articles.locator('[data-shelf="inbox"]').click();
        await this.open();
      }
    },
  };
}

async function download(page, view, origin) {
  const next = page.waitForResponse(origin + "/v2/changes");
  await view.refresh.click();
  assert.equal((await next).status(), 200);
  await expect(view.refresh).toBeEnabled();
  await expect(page.locator("#download-status")).toHaveText(
    "Available articles downloaded.",
  );
}

async function disconnected(context, page, offline) {
  await context.setOffline(offline);
  await page.waitForFunction((online) => navigator.onLine === online, !offline);
}

async function reloadSignedIn(page) {
  await page.reload();
  await expect(page.locator("#session-status")).toContainText("Signed in as ");
}

async function optIn(page, view, origin) {
  const change = page.waitForResponse(origin + preferences + "changes");
  await view.sync.check();
  assert.equal((await change).status(), 200);
  await expect(view.sync).toBeChecked();
  await expect(view.status).toBeVisible();
  assert.ok(
    await view.status.evaluate(
      (node) =>
        ["status", "alert"].includes(node.getAttribute("role")) ||
        ["polite", "assertive"].includes(node.getAttribute("aria-live")),
    ),
    "Favorites updates are announced in a live region",
  );
  await expect(view.toggle).toHaveAccessibleName("Favorite");
}

async function secondReplica(browser, proof) {
  const { origin, credentials, device, article } = proof;
  const other = await browser.newContext();
  try {
    const page = await other.newPage();
    await page.goto(origin);
    await expect(page.locator("#session-status")).toHaveText("Signed out.");
    await page.getByLabel("Username").fill(credentials.username);
    await page.getByLabel("Password").fill(credentials.password);
    const [login] = await Promise.all([
      page.waitForResponse(origin + "/v1/login"),
      page.getByRole("button", { name: "Sign in", exact: true }).click(),
    ]);
    assert.equal(login.status(), 200);
    assert.notEqual((await login.json()).device, device);
    const view = library(page, article);
    await expect(view.sync).not.toBeChecked();
    await expect(page.locator("#automatic-downloads")).not.toBeChecked();
    await download(page, view, origin);
    await view.open();
    await view.pressed(false);
    await optIn(page, view, origin);
    await view.pressed(true);
    await view.checkShelf(true);
    return { other, page, view };
  } catch (error) {
    await other.close();
    throw error;
  }
}

async function confirmWithoutSync(page, view, proof, value) {
  const { favoriteReply, origin } = proof;
  await page.waitForLoadState("networkidle");
  await expect.poll(favoriteReply.idle).toBe(true);
  const count = favoriteReply.count();
  await view.toggle.click();
  await view.pressed(value);
  await view.checkShelf(value);
  await reloadSignedIn(page);
  await expect(view.sync).not.toBeChecked();
  await view.open();
  await view.pressed(value);
  await download(page, view, origin);
  await view.reading();
  await disconnected(page.context(), page, true);
  await disconnected(page.context(), page, false);
  await page.clock.fastForward(90_000);
  await page.waitForLoadState("networkidle");
  await expect.poll(favoriteReply.idle).toBe(true);
  assert.equal(
    favoriteReply.count(),
    count,
    "Local stars must not contact the preference service",
  );
}

async function offlineChoice(page, view, origin) {
  await disconnected(page.context(), page, true);
  await view.toggle.click();
  await view.pressed(true);
  const cached = await page.reload();
  assert.ok(
    cached.fromServiceWorker(),
    "Offline favorites reload uses the packaged worker",
  );
  await expect(page.locator("#session-status")).toContainText(
    "Offline saved account ",
  );
  await view.open();
  await view.pressed(true);
  await view.checkShelf(true);
  const synced = page.waitForResponse(
    (response) =>
      response.url() === origin + assignment && response.status() === 200,
  );
  await disconnected(page.context(), page, false);
  await reloadSignedIn(page);
  await synced;
  await expect(view.sync).toBeChecked();
  await view.open();
  await view.pressed(true);
}

async function optimisticRemoval(remote, proof) {
  const { page, view } = remote;
  const held = proof.favoriteReply.hold();
  const response = page.waitForResponse(proof.origin + assignment);
  try {
    await view.toggle.click();
    await expect.poll(held.arrived).toBe(true);
    await view.pressed(false);
  } finally {
    held.release();
  }
  assert.equal((await response).status(), 200);
  await view.checkShelf(false);
}

export async function checkFavoritesDelivery(page, proof) {
  const { origin, favoriteReply, article } = proof;
  const view = library(page, article);
  await expect
    .poll(() => view.sync.count(), {
      message: "The packaged reader exposes Sync favorites",
    })
    .toBe(1);
  await expect(page.locator("#sync-favorites")).not.toBeChecked();
  await expect(view.toggle).toHaveAccessibleName("Favorite on this device");
  assert.equal(
    favoriteReply.count(),
    0,
    "Signed-in local readers must not negotiate favorites",
  );
  await confirmWithoutSync(page, view, proof, true);
  const uploaded = page.waitForResponse(origin + assignment);
  await optIn(page, view, origin);
  assert.equal(
    (await uploaded).status(),
    200,
    "Enrollment uploaded the preexisting local star",
  );
  const remote = await secondReplica(page.context().browser(), proof);
  try {
    await disconnected(page.context(), page, true);
    await optimisticRemoval(remote, proof);
    await view.pressed(true);
    await disconnected(page.context(), page, false);
    await download(page, view, origin);
    await view.pressed(false);
    await view.checkShelf(false);
    await offlineChoice(page, view, origin);
    await download(remote.page, remote.view, origin);
    await remote.view.pressed(true);
  } finally {
    await remote.other.close();
  }
  await view.sync.uncheck();
  await expect(view.sync).not.toBeChecked();
  await expect(view.toggle).toHaveAccessibleName("Favorite on this device");
  await view.pressed(true);
  await confirmWithoutSync(page, view, proof, false);
  console.log(
    "Isolated readers voluntarily synchronized stars, reconciled an offline choice and stopped requests on opt-out.",
  );
}
