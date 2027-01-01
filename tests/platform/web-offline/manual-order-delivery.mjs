import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";
import { isWritePost } from "./article-tag-delivery.mjs";

async function publish(page, { origin, csrf }, title, text) {
  const id = "item:" + randomUUID();
  const created = await page.request.put(origin + "/v1/items/" + id, {
    data: { id, title, text, url: "https://example.invalid/" + id },
    headers: { "X-CSRF-Token": csrf },
  });
  assert.equal(created.status(), 200);
  return { id, title };
}

function checkMutation(request, proof, items, receipt) {
  const envelope = request.postDataJSON();
  assert.deepEqual(
    envelope.generations,
    Object.fromEntries(items.map((id) => [id, 1])),
  );
  const { command, identity, payload_hash } = JSON.parse(envelope.frame).payload
    .Mutation;
  assert.deepEqual(command, { command: "Reorder", items });
  assert.deepEqual(identity.destination, proof.destination);
  assert.equal(identity.epoch, proof.epoch);
  assert.equal(identity.device, proof.device);
  assert.equal(
    identity.incarnation,
    proof.device.replace(/^device:/u, "incarnation:"),
  );
  assert.equal(identity.sequence, 1);
  assert.match(identity.operation, /^operation:/u);
  assert.match(payload_hash, /^[0-9a-f]{64}$/u);
  const outcome = {
    operation: identity.operation,
    payload_hash,
    result: "Accepted",
  };
  assert.deepEqual(JSON.parse(receipt), outcome);
  return { effect: command, outcome };
}

async function checkFeed(feeds, accepted) {
  const records = [];
  for (const response of feeds) {
    assert.equal(response.status(), 200);
    for (const event of (await response.json()).events) {
      if (event.action === "typed") {
        const { effect, outcome } = event.record;
        records.push({ effect, outcome });
      }
    }
  }
  assert.deepEqual(records, [accepted]);
}

export async function checkManualOrderDelivery(page, proof) {
  const { article, origin, owner, feeds, download } = proof;
  const hidden = await publish(page, proof, "Interlude", "Field notes.");
  const middle = await publish(
    page,
    proof,
    "Map",
    "Synthetic article about maps.",
  );
  const last = await publish(
    page,
    proof,
    "Trail",
    "Synthetic article about trails.",
  );
  const proposed = [last, hidden, article, middle];
  const confirmed = proposed.map(({ title }) => title);
  const original = [article.title, hidden.title, middle.title, last.title];
  const filtered = [article.title, middle.title, last.title];

  const before = proof.proxyWrites();
  const writes = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === origin && isWritePost(request.method(), url.pathname))
      writes.push(url.pathname);
  });
  const checkWrites = (count) => {
    assert.deepEqual(writes, Array(count).fill("/v2/mutations"));
    assert.equal(proof.proxyWrites(), before + count);
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  const titles = page.locator(".folio-stories .folio-title:visible");
  const manual = () =>
    page.getByLabel("Order articles").selectOption({ label: "Manual" });
  const search = page.getByRole("searchbox", {
    name: "Search offline articles",
  });
  const filter = async (expected) => {
    await search.fill('"synthetic article"');
    await search.press("Enter");
    await expect(titles).toHaveText(expected);
  };
  const move = button("Move here");
  const chooseFirst = async () => {
    await button("Select articles").click();
    await page
      .locator(".folio-stories")
      .getByRole("button", { name: last.title })
      .click();
    const picker = page.getByLabel("Position in this list");
    await expect(picker.locator("option")).toHaveText(
      filtered.map((title, index) => String(index + 1) + " · " + title),
    );
    await expect(move).toBeDisabled();
    await picker.selectOption({ label: "1 · " + article.title });
    await expect(move).toBeEnabled();
  };
  await download.click();
  await expect(page.locator("#offline-articles")).toContainText(
    "4 confirmed articles.",
  );
  await manual();
  await expect(titles).toHaveText(original);
  await filter(filtered);
  await chooseFirst();
  await button("Cancel").click();
  await expect(move).toBeHidden();
  await expect(titles).toHaveText(filtered);
  await button("Clear search").click();
  await expect(titles).toHaveText(original);
  await filter(filtered);
  await chooseFirst();
  checkWrites(0);

  const send = async (action) => {
    const [reply] = await Promise.all([
      page.waitForResponse(origin + "/v2/mutations"),
      action.click(),
    ]);
    return reply;
  };
  const checkpoint = feeds.length;
  const loss = proof.loseMutationReply();
  const lost = await send(move);
  assert.equal(lost.status(), 502);
  const bytes = lost.request().postDataBuffer();
  const accepted = checkMutation(
    lost.request(),
    proof,
    proposed.map(({ id }) => id),
    loss.first(),
  );
  const retry = button("Retry order change");
  await expect(retry).toBeEnabled();
  await expect(titles).toHaveText(filtered);
  checkWrites(1);

  await page.reload();
  const session = page.locator("#session-status");
  await expect(session).toHaveText("Signed in as " + owner);
  await expect(retry).toBeEnabled();
  await manual();
  await expect(titles).toHaveText(original);
  await filter(filtered);
  await button("Clear search").click();
  await download.click();
  await expect(page.locator("#download-status")).toHaveText(
    "Available articles downloaded.",
  );
  await expect(titles).toHaveText(confirmed);
  await checkFeed(feeds.slice(checkpoint), accepted);
  await expect(retry).toBeEnabled();
  await expect(download).toBeEnabled();
  checkWrites(1);

  const beforeRetry = feeds.length;
  const replay = await send(retry);
  assert.equal(replay.status(), 200);
  assert.deepEqual(replay.request().postDataBuffer(), bytes);
  assert.deepEqual(await replay.body(), loss.first());
  await expect(retry).toBeHidden();
  await expect(page.locator(".folio-order-recovery")).toHaveText(
    "Order saved.",
  );
  await expect(titles).toHaveText(confirmed);
  assert.ok(
    feeds.length > beforeRetry,
    "Retry downloaded a fresh changes page",
  );
  assert.equal(
    feeds[beforeRetry].request().postDataJSON().cursor,
    (await feeds[beforeRetry - 1].json()).cursor,
  );
  await checkFeed(feeds.slice(checkpoint), accepted);
  checkWrites(2);

  await page.context().setOffline(true);
  const offline = await page.reload();
  assert.ok(offline.fromServiceWorker());
  await expect(session).toHaveText("Offline saved account " + owner);
  await expect(download).toBeDisabled();
  await manual();
  await expect(titles).toHaveText(confirmed);
  await filter([last.title, article.title, middle.title]);
  await expect(retry).toBeHidden();
  checkWrites(2);
  console.log(
    "Filtered manual move preserved hidden positions, recovered the accepted receipt on explicit retry and reopened offline.",
  );
}
