import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const assignment = "/v2/favorites/set";
const preferences = "/v2/favorites/";

// Forward every request to the real service. Withhold only an explicitly armed
// successful assignment reply, after the upstream body is complete.
export function holdFavoriteReply() {
  let count = 0;
  let active = 0;
  let nonReadRequests = 0;
  let waiting;
  return {
    observe(req, res) {
      active++;
      if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) nonReadRequests++;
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
    nonReadRequests: () => nonReadRequests,
    hold() {
      assert.equal(waiting, undefined);
      let release;
      const released = new Promise((resolve) => {
        release = resolve;
      });
      const held = { arrived: false, released };
      waiting = held;
      return {
        arrived: () => held.arrived,
        release() {
          if (waiting === held) waiting = undefined;
          release();
        },
      };
    },
    intercept(req, res, reply) {
      if (
        !waiting ||
        req.method !== "POST" ||
        req.url !== assignment ||
        reply.statusCode !== 200
      )
        return false;
      const held = waiting;
      waiting = undefined;
      const parts = [];
      reply.on("data", (part) => parts.push(part));
      reply.on("end", async () => {
        held.arrived = true;
        await held.released;
        res
          .writeHead(reply.statusCode, reply.headers)
          .end(Buffer.concat(parts));
      });
      return true;
    },
  };
}

async function shelfCount(button, count) {
  const badge = button.locator(".folio-shelf-total");
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText(String(count));
  await expect(button).toHaveAccessibleDescription(
    count === 1 ? "1 downloaded article" : "0 downloaded articles",
  );
}

function library(page, article) {
  const articles = page.locator("#offline-articles");
  return {
    condensed: page.getByRole("checkbox", {
      name: "Condensed list",
      exact: true,
    }),
    back: articles.getByRole("button", { name: /Back to articles/u }),
    inbox: articles.getByRole("button", { name: "Reading list", exact: true }),
    sync: page.getByRole("checkbox", { name: "Sync favorites", exact: true }),
    status: page.locator("#favorites-status"),
    refresh: page.getByRole("button", { name: "Download articles" }),
    toggle: articles.locator(".folio-favorite"),
    shelf: articles.getByRole("button", { name: "Favorites", exact: true }),
    row: articles.getByRole("button", { name: new RegExp(article.title, "u") }),
    async listDensity(condensed) {
      await expect(this.condensed).toBeChecked({ checked: condensed });
      await expect(
        this.row.getByText(article.title, { exact: true }),
      ).toBeVisible();
      const excerpt = this.row.locator(".folio-excerpt");
      if (condensed) await expect(excerpt).toBeHidden();
      else await expect(excerpt).toBeVisible();
    },
    async counts(favorite) {
      await shelfCount(this.inbox, 1);
      await shelfCount(this.shelf, Number(favorite));
    },
    async open() {
      await this.row.click();
      await this.reading();
    },
    async reading() {
      await expect(
        articles.getByRole("heading", { name: article.title, exact: true }),
      ).toBeVisible();
      await expect(articles.locator(".article-text")).toBeVisible();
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
      await this.back.click();
      await this.counts(value);
      await this.shelf.click();
      if (value) {
        await expect(this.row).toBeVisible();
        await this.open();
      } else {
        await expect(this.row).toBeHidden();
        await this.inbox.click();
        await this.open();
      }
    },
  };
}

async function observeResponses(page, urls, action) {
  const replies = new Map();
  const record = (response) => {
    if (urls.includes(response.url()))
      replies.set(response.url(), response.status());
  };
  page.on("response", record);
  try {
    await action();
    await expect
      .poll(() => urls.map((url) => replies.get(url)))
      .toEqual(urls.map(() => 200));
  } finally {
    page.off("response", record);
  }
}

async function download(page, view, origin) {
  await observeResponses(page, [origin + "/v2/changes"], () =>
    view.refresh.click(),
  );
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

const consent =
  /(?:existing|current|already).*?(?:favorites?|stars?)|(?:favorites?|stars?).*?(?:existing|current|already)/iu;

async function optIn(page, view, urls) {
  await expect(view.sync).toHaveAccessibleDescription(consent);
  const description = await view.sync.getAttribute("aria-describedby");
  assert.ok(description, "The sync control identifies its consent explanation");
  await expect(view.sync).toHaveAccessibleDescription(
    /sync|share|send|upload/iu,
  );
  for (const id of description.split(/\s+/u))
    await expect(page.locator(`[id="${id}"]`)).toBeVisible();
  await observeResponses(page, urls, () => view.sync.check());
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
    await view.listDensity(false);
    await view.counts(false);
    await view.open();
    await view.pressed(false);
    await optIn(page, view, [origin + preferences + "changes"]);
    await view.pressed(true);
    await view.checkShelf(true);
    return { other, page, view };
  } catch (error) {
    await other.close();
    throw error;
  }
}

async function idleCount(page, favoriteReply) {
  await page.waitForLoadState("networkidle");
  await expect.poll(favoriteReply.idle).toBe(true);
  return favoriteReply.count();
}

async function confirmWithoutSync(page, view, proof, value, count) {
  const { favoriteReply, origin } = proof;
  await view.toggle.click();
  await view.pressed(value);
  await view.checkShelf(value);
  await reloadSignedIn(page);
  await view.listDensity(true);
  await view.counts(value);
  await expect(view.sync).not.toBeChecked();
  await view.open();
  await view.pressed(value);
  await download(page, view, origin);
  await view.reading();
  await disconnected(page.context(), page, true);
  await disconnected(page.context(), page, false);
  await page.clock.fastForward(90_000);
  assert.equal(
    await idleCount(page, favoriteReply),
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
  let verified = false;
  const attempts = [];
  const recordSession = (response) => {
    if (
      response.url() === origin + "/v1/session" &&
      response.status() === 200 &&
      !response.fromServiceWorker()
    )
      verified = true;
  };
  const recordAssignment = (request) => {
    if (request.url() === origin + assignment && request.method() === "POST")
      attempts.push(verified);
  };
  page.on("response", recordSession);
  page.on("request", recordAssignment);
  try {
    await observeResponses(page, [origin + assignment], async () => {
      await disconnected(page.context(), page, false);
      await reloadSignedIn(page);
    });
    assert.ok(
      attempts.length > 0 && attempts.every(Boolean),
      "Queued stars are only submitted after successful online session verification",
    );
  } finally {
    page.off("response", recordSession);
    page.off("request", recordAssignment);
  }
  await expect(view.sync).toBeChecked();
  await view.open();
  await view.pressed(true);
}

async function optimisticRemoval(remote, proof) {
  const { page, view } = remote;
  const held = proof.favoriteReply.hold();
  await observeResponses(page, [proof.origin + assignment], async () => {
    try {
      await view.toggle.click();
      await expect.poll(held.arrived).toBe(true);
      await view.pressed(false);
    } finally {
      held.release();
    }
  });
  await view.checkShelf(false);
}

async function changeDensity(page, view, favoriteReply, condensed, favorite) {
  await view.back.click();
  await view.listDensity(!condensed);
  await view.counts(favorite);
  const requests = await idleCount(page, favoriteReply);
  const writes = favoriteReply.nonReadRequests();
  await view.condensed.setChecked(condensed);
  await page.clock.fastForward(90_000);
  await view.listDensity(condensed);
  await view.counts(favorite);
  await expect(view.sync).not.toBeChecked();
  await view.open();
  assert.equal(await idleCount(page, favoriteReply), requests);
  assert.equal(
    favoriteReply.nonReadRequests(),
    writes,
    "List density stays local",
  );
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
  const initial = await idleCount(page, favoriteReply);
  assert.equal(
    initial,
    0,
    "Signed-in local readers must not negotiate favorites",
  );
  await changeDensity(page, view, favoriteReply, true, false);
  await confirmWithoutSync(page, view, proof, true, initial);
  await optIn(page, view, [
    origin + assignment,
    origin + preferences + "changes",
  ]);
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
    await remote.view.back.click();
    await remote.view.listDensity(false);
    await remote.view.counts(true);
    await remote.view.shelf.click();
    await remote.view.open();
  } finally {
    await remote.other.close();
  }
  const count = await idleCount(page, favoriteReply);
  await view.sync.uncheck();
  await expect(view.sync).not.toBeChecked();
  await expect(view.toggle).toHaveAccessibleName("Favorite on this device");
  await view.pressed(true);
  await confirmWithoutSync(page, view, proof, false, count);
  await changeDensity(page, view, favoriteReply, false, false);
  console.log(
    "Isolated readers voluntarily synchronized stars, reconciled an offline choice and stopped requests on opt-out.",
  );
}
