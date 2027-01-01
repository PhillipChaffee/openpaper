import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const name = "Field <i>雪</i>";
const label = name + " · Tag 1";
const mutations = "/v2/mutations";
const naming = "/v2/tags/name";
const readOnlyPosts = new Set([
  "/v2/changes",
  "/v2/folders/names",
  "/v2/tags/names",
  "/v2/favorites/changes",
  "/v2/reading-position/get",
  "/v2/article-annotations/changes",
]);
const button = (scope, name) =>
  scope.getByRole("button", { name, exact: true });

export function isWritePost(method, pathname) {
  return method === "POST" && !readOnlyPosts.has(pathname);
}

function observeWrites(page, origin) {
  const writes = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === origin && isWritePost(request.method(), url.pathname))
      writes.push(request);
  });
  return writes;
}

function mutation(request, proof, sequence, generations) {
  const envelope = request.postDataJSON();
  assert.deepEqual(envelope.generations, generations);
  const { command, identity, payload_hash } = JSON.parse(envelope.frame).payload
    .Mutation;
  assert.deepEqual(identity.destination, proof.destination);
  assert.equal(identity.epoch, proof.epoch);
  assert.equal(identity.device, proof.device);
  assert.equal(identity.sequence, sequence);
  assert.match(identity.operation, /^operation:/u);
  assert.match(payload_hash, /^[0-9a-f]{64}$/u);
  return {
    effect: command,
    outcome: {
      operation: identity.operation,
      payload_hash,
      result: "Accepted",
    },
  };
}

async function checkReply(request, expected) {
  const response = await request.response();
  assert.equal(response?.status(), 200);
  assert.deepEqual(await response.json(), expected);
}

async function checkFeed(feeds, expected) {
  const records = [];
  for (const reply of feeds) {
    assert.equal(reply.status(), 200);
    for (const event of (await reply.json()).events) {
      if (event.action === "typed") {
        const { outcome, effect } = event.record;
        records.push({ outcome, effect });
      }
    }
  }
  assert.deepEqual(records, expected);
}

async function checkFilters(page, tag, article, attached) {
  const filter = page.getByRole("combobox", { name: "Filter by tag" });
  const titles = page.locator(".folio-stories .folio-title:visible");
  await filter.selectOption({ label });
  await expect(filter).toHaveValue(tag);
  await expect(titles).toHaveText(attached ? [article.title] : []);
  await filter.selectOption({ label: "Untagged" });
  await expect(titles).toHaveText(attached ? [] : [article.title]);
  await filter.selectOption({ label: "All tags" });
  await expect(titles).toHaveText([article.title]);
}

export async function checkArticleTagDelivery(page, proof) {
  const { article, origin, owner, feeds, openArticle } = proof;
  const writes = observeWrites(page, origin);
  const beforeTagWrites = proof.proxyWrites();
  const paths = () => writes.map((write) => new URL(write.url()).pathname);
  const beforeCreate = feeds.length;
  const panel = page.locator(".article-tags");
  const showTags = () => panel.getByText("Tags", { exact: true }).click();
  const attached = panel.getByRole("listitem");
  const back = page.getByRole("button", { name: /Back to articles/u });
  await showTags();
  await panel.getByLabel("Tag name").fill(name);
  await button(panel, "Create and add").click();
  await expect(attached).toHaveText([label]);
  await expect(attached.locator("i")).toHaveCount(0);
  assert.deepEqual(paths(), [mutations, naming, mutations]);
  const [creation, assignment, addition] = writes;
  const created = mutation(creation, proof, 1, {});
  const tag = created.effect.tag;
  assert.match(tag, /^tag:/u);
  assert.deepEqual(created.effect, { command: "CreateTag", tag });
  await checkReply(creation, created.outcome);
  const pairing = {
    destination: proof.destination,
    epoch: proof.epoch,
    tag,
    name,
  };
  assert.deepEqual(assignment.postDataJSON(), pairing);
  await checkReply(assignment, pairing);
  const item = article.id;
  const generations = { [item]: proof.generation };
  const added = mutation(addition, proof, 2, generations);
  const membership = added.effect.membership;
  assert.match(membership, /^membership:/u);
  assert.deepEqual(added.effect, { command: "AddTag", item, tag, membership });
  await checkReply(addition, added.outcome);
  await checkFeed(feeds.slice(beforeCreate), [created, added]);

  await page.context().setOffline(true);
  const offline = await page.reload();
  assert.ok(
    offline.fromServiceWorker(),
    "The installed worker served the offline reader",
  );
  const session = page.locator("#session-status");
  await expect(session).toHaveText("Offline saved account " + owner);
  await checkFilters(page, tag, article, true);
  await openArticle();
  await showTags();
  await expect(attached).toHaveText([label]);
  await expect(panel.getByLabel("Choose a tag")).toBeHidden();

  await page.context().setOffline(false);
  await page.reload();
  await expect(session).toHaveText("Signed in as " + owner);
  await openArticle();
  await showTags();
  await panel.getByLabel("Choose a tag").selectOption({ label });
  const loss = proof.loseRemovalReply();
  const [lost] = await Promise.all([
    page.waitForResponse(origin + mutations),
    button(panel, "Remove tag").click(),
  ]);
  assert.equal(lost.status(), 502);
  assert.deepEqual(paths(), [mutations, naming, mutations, mutations]);
  const original = lost.request().postDataBuffer();
  const removed = mutation(lost.request(), proof, 3, generations);
  assert.deepEqual(removed.effect, {
    command: "RemoveTag",
    item,
    tag,
    observed: [membership],
  });
  assert.deepEqual(JSON.parse(loss.first()), removed.outcome);
  await expect(attached).toHaveText([label]);
  assert.equal(
    proof.proxyWrites(),
    beforeTagWrites + 4,
    "The proxy received four explicit tag writes",
  );
  await back.click();
  const retry = button(page, "Retry tag change");
  await expect(retry).toBeEnabled();
  await page.reload();
  await expect(session).toHaveText("Signed in as " + owner);
  await expect(retry).toBeEnabled();
  await checkFilters(page, tag, article, true);
  await page
    .getByRole("combobox", { name: "Filter by tag" })
    .selectOption({ label: "Untagged" });
  await expect(page.locator(".folio-stories .folio-title:visible")).toHaveCount(
    0,
  );
  await expect(retry).toBeEnabled();
  assert.equal(
    writes.length,
    4,
    "Reopening the pending removal did not send a write",
  );

  assert.equal(
    proof.proxyWrites(),
    beforeTagWrites + 4,
    "Reload and filtering sent no write through the proxy",
  );

  const beforeRetry = feeds.length;
  const [replay] = await Promise.all([
    page.waitForResponse(origin + mutations),
    retry.click(),
  ]);
  assert.equal(replay.status(), 200);
  assert.deepEqual(replay.request().postDataBuffer(), original);
  assert.deepEqual(await replay.body(), loss.first());
  await expect(retry).toBeHidden();
  await checkFilters(page, tag, article, false);
  await openArticle();
  await showTags();
  await expect(
    panel.getByText("No tags on this article.", { exact: true }),
  ).toBeVisible();
  await expect(attached).toHaveCount(0);
  await expect(button(panel, "Add tag")).toBeEnabled();
  await checkFeed(feeds.slice(beforeRetry), [removed]);
  assert.equal(
    proof.proxyWrites(),
    beforeTagWrites + 5,
    "Only the explicit retry reached the proxy",
  );
  assert.deepEqual(paths(), [
    mutations,
    naming,
    mutations,
    mutations,
    mutations,
  ]);
  console.log(
    "Installed reader created, named and added a tag, reopened it offline, and explicitly replayed the accepted removal.",
  );
}
