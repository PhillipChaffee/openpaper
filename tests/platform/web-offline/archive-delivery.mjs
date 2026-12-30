import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const endpoint = "/v2/mutations";

function controls(page, article) {
  const panel = page.locator("#offline-articles");
  return {
    action: panel.locator(".article-archive"),
    status: panel.locator(".article-archive-status"),
    body: panel.locator(".article-text"),
    marker: panel.locator(".article-lifecycle"),
    row: panel.getByRole("button", { name: article.title }),
    filter: panel.locator("#article-lifecycle-filter"),
    download: page.locator("#download-articles"),
  };
}

async function send(page, origin, action, label) {
  await expect(action).toHaveText(label);
  const [reply] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url() === origin + endpoint &&
        response.request().method() === "POST",
    ),
    action.click(),
  ]);
  const bytes = reply.request().postDataBuffer();
  assert.ok(bytes && bytes.length < 8192, "Expected a bounded V2 mutation");
  return { reply, bytes };
}

function checkMutation(bytes, id, lifecycle, device) {
  const envelope = JSON.parse(bytes.toString("utf8"));
  assert.deepEqual(envelope.generations, { [id]: 1 });
  const mutation = JSON.parse(envelope.frame).payload.Mutation;
  assert.deepEqual(mutation.command, {
    command: "SetLifecycle",
    items: [id],
    lifecycle,
  });
  assert.equal(mutation.identity.device, device);
  assert.equal(mutation.identity.sequence, 1);
  return mutation.identity.operation;
}

async function signInOther(page, origin, credentials, firstDevice) {
  await page.goto(origin);
  await expect(page.locator("#session-status")).toHaveText("Signed out.");
  await page.getByLabel("Username").fill(credentials.username);
  await page.getByLabel("Password").fill(credentials.password);
  const [login] = await Promise.all([
    page.waitForResponse(origin + "/v1/login"),
    page.getByRole("button", { name: "Sign in", exact: true }).click(),
  ]);
  assert.equal(login.status(), 200);
  const { device } = await login.json();
  assert.ok(
    device && device !== firstDevice,
    "Expected an independent login device",
  );
  return device;
}

// Keep the original article open while a separately signed-in browser restores it.
export async function checkArchiveRoundTrip(
  page,
  { origin, credentials, device, article, loss },
) {
  const first = controls(page, article);
  const otherContext = await page.context().browser().newContext();
  let sends = 0;
  const countSend = (request) => {
    if (request.url() === origin + endpoint && request.method() === "POST")
      sends++;
  };
  page.on("request", countSend);
  try {
    await expect(first.marker).toBeHidden();
    const attempted = await send(page, origin, first.action, "Archive");
    assert.equal(attempted.reply.status(), 502);
    const committed = JSON.parse(loss.first().toString("utf8"));
    assert.equal(
      committed.operation,
      checkMutation(attempted.bytes, article.id, "Archived", device),
    );
    assert.equal(committed.result, "Accepted");
    await expect(first.action).toHaveText("Retry archive");
    await expect(first.status).not.toBeEmpty();

    await page.reload();
    await first.row.click();
    await expect(first.action).toHaveText("Retry archive");
    assert.equal(sends, 1, "Opening a pending article must not send it");

    const other = await otherContext.newPage();
    other.setDefaultTimeout(10_000);
    other.setDefaultNavigationTimeout(15_000);
    const otherDevice = await signInOther(other, origin, credentials, device);
    const second = controls(other, article);
    await second.download.click();
    await expect(second.filter).toBeVisible();
    await expect(second.filter).toHaveValue("inbox");
    await expect(second.row).toHaveCount(0);
    await second.filter.selectOption("archive");
    await expect(second.row.locator(".article-lifecycle")).toBeVisible();
    await expect(second.row.locator(".article-lifecycle")).toHaveText(
      "Archived",
    );
    await second.row.click();
    await expect(second.body).toHaveText(article.text);
    await expect(second.marker).toBeVisible();
    await expect(second.marker).toHaveText("Archived");

    await first.download.click();
    await expect(first.marker).toBeVisible();
    await expect(first.marker).toHaveText("Archived");
    await expect(first.action).toHaveText("Retry archive");
    assert.equal(
      sends,
      1,
      "Only the user's retry may resend the pending archive",
    );
    const retried = await send(page, origin, first.action, "Retry archive");
    assert.equal(retried.reply.status(), 200);
    assert.ok(
      retried.bytes.equals(attempted.bytes),
      "Retry must preserve every original POST byte",
    );
    assert.deepEqual(await retried.reply.json(), committed);
    await first.download.click();
    await expect(first.action).toHaveText("Move to Inbox");
    await expect(first.marker).toHaveText("Archived");

    const restored = await send(other, origin, second.action, "Move to Inbox");
    assert.equal(restored.reply.status(), 200);
    const restore = await restored.reply.json();
    assert.equal(
      restore.operation,
      checkMutation(restored.bytes, article.id, "Inbox", otherDevice),
    );
    assert.notEqual(restore.operation, committed.operation);
    assert.equal(restore.result, "Accepted");
    await first.download.click();
    await expect(first.marker).toBeHidden();
    await expect(first.action).toHaveText("Archive");
    await expect(first.body).toHaveText(article.text);
    assert.equal(sends, 2);
    console.log(
      "Archive committed once, retried with identical bytes, and restored from a second device.",
    );
  } finally {
    page.off("request", countSend);
    await otherContext.close();
  }
}
