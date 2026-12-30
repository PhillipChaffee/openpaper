import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const endpoint = "/v2/mutations";

function controls(page, article) {
  const panel = page.locator("#offline-articles");
  return {
    action: panel.locator(".article-archive"),
    trash: panel.locator(".article-trash"),
    placement: panel.locator(".article-placement"),
    back: panel.getByRole("button", { name: /Back to articles/u }),
    search: panel.getByLabel("Search offline articles"),
    submitSearch: panel.getByRole("button", { name: "Search", exact: true }),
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

function checkMutation(bytes, id, lifecycle, device, sequence = 1) {
  const envelope = JSON.parse(bytes.toString("utf8"));
  assert.deepEqual(envelope.generations, { [id]: 1 });
  const mutation = JSON.parse(envelope.frame).payload.Mutation;
  assert.deepEqual(mutation.command, {
    command: "SetLifecycle",
    items: [id],
    lifecycle,
  });
  assert.equal(mutation.identity.device, device);
  assert.equal(mutation.identity.sequence, sequence);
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
    await expect(first.trash).toHaveText("Move to Trash");
    await expect(first.trash).toBeEnabled();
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
    await expect(second.trash).toHaveText("Move to Trash");
    await expect(second.trash).toBeEnabled();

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

// The server must contain a real folder so that hiding placement in Trash
// proves the restriction even when a destination is available.
async function createFolder(page, destination, device) {
  const operation = "operation:" + randomUUID();
  const folder = "folder:" + randomUUID();
  await page.evaluate(
    async ({ destination, device, operation, folder }) => {
      const { openStore } = await import("./storage.js");
      const { applyEdit, selectReplica } = await import("./web.js");
      const local = document.querySelector("#saved-account").value;
      const db = await openStore("openpaper", () => {});
      try {
        const { binding, generation } = await selectReplica(
          db, { local, destination }, operation,
        );
        if (binding.last_sequence !== 0 || binding.device !== device)
          throw Error("Expected the fresh signed-in authoring device");
        await applyEdit(db, {
          library: local,
          expectedGeneration: generation,
          binding,
          command: { command: "CreateFolder", folder },
          identity: {
            destination,
            epoch: binding.epoch,
            incarnation: binding.incarnation,
            device,
            sequence: 1,
            operation,
            base: [],
          },
        });
      } finally {
        db.close();
      }
    },
    { destination, device, operation, folder },
  );
  await page.reload();
  await page.locator("#folder-send").click();
  await expect(page.locator("#folder-status")).toHaveText("Folder saved.");
  await expect(page.locator("#article-folder-filter")).toBeVisible();
}

async function openTrash(page, view, article) {
  await expect(view.filter).toHaveValue("inbox");
  await expect(view.row).toHaveCount(0);
  await view.filter.selectOption("all");
  await expect(view.row).toHaveCount(0);
  await view.filter.selectOption("trash");
  await expect(view.row).toHaveCount(1);
  await expect(view.row.locator(".article-lifecycle")).toHaveText("In Trash");
  await view.search.fill("handbook");
  await view.submitSearch.click();
  await expect(page.locator("#offline-articles")).toContainText(
    "1 matching article in Trash.",
  );
  await expect(view.row).toHaveCount(1);
  await view.row.click();
  await expect(view.marker).toHaveText("In Trash");
  await expect(view.body).toBeVisible();
  assert.equal(await view.body.textContent(), article.text);
  await expect(view.placement).toBeHidden();
  await expect(view.trash).toBeHidden();
}

export async function checkTrashRoundTrip(
  page,
  { origin, credentials, device, article, loss, destination, owner },
) {
  const first = controls(page, article);
  const context = page.context();
  const otherContext = await context.browser().newContext();
  let sends = 0;
  const countSend = (request) => {
    if (request.url() === origin + endpoint && request.method() === "POST")
      sends++;
  };
  page.on("request", countSend);
  try {
    await createFolder(page, destination, device);
    await first.row.click();
    await expect(first.placement).toBeVisible();
    await expect(first.trash).toBeEnabled();
    const attempted = await send(page, origin, first.trash, "Move to Trash");
    assert.equal(attempted.reply.status(), 502);
    const committed = JSON.parse(loss.first().toString("utf8"));
    assert.equal(
      committed.operation,
      checkMutation(attempted.bytes, article.id, "Trashed", device, 2),
    );
    assert.equal(committed.result, "Accepted");
    await expect(first.action).toHaveText("Retry move to Trash");
    await expect(first.trash).toBeHidden();

    await page.reload();
    await expect(page.locator("#session-status")).toHaveText("Signed in as " + owner);
    await first.row.click();
    await expect(first.action).toHaveText("Retry move to Trash");
    await expect(first.trash).toBeHidden();
    assert.equal(sends, 1);

    const other = await otherContext.newPage();
    other.setDefaultTimeout(10_000);
    other.setDefaultNavigationTimeout(15_000);
    const otherDevice = await signInOther(other, origin, credentials, device);
    await expect(other.locator("#session-status")).toHaveText("Signed in as " + owner);
    const second = controls(other, article);
    await second.download.click();
    await expect(second.filter).toBeVisible();
    await openTrash(other, second, article);
    await expect(second.action).toHaveText("Restore to Inbox");

    await first.download.click();
    await expect(first.marker).toHaveText("In Trash");
    await expect(first.action).toHaveText("Retry move to Trash");
    await expect(first.trash).toBeHidden();
    assert.equal(sends, 1, "Only the user's retry may resend the Trash mutation");
    const retried = await send(page, origin, first.action, "Retry move to Trash");
    assert.equal(retried.reply.status(), 200);
    assert.ok(retried.bytes.equals(attempted.bytes));
    assert.deepEqual(await retried.reply.json(), committed);
    await expect(first.action).toHaveText("Restore to Inbox");
    await expect(first.placement).toBeHidden();

    await context.setOffline(true);
    try {
      const reloaded = await page.reload();
      assert.ok(reloaded.fromServiceWorker());
      await expect(page.locator("#session-status")).toHaveText("Offline saved account " + owner);
      await openTrash(page, first, article);
      await expect(first.action).toBeHidden();
    } finally {
      await context.setOffline(false);
    }
    await page.reload();
    await expect(page.locator("#session-status")).toHaveText("Signed in as " + owner);
    await openTrash(page, first, article);
    await expect(first.action).toHaveText("Restore to Inbox");

    const restored = await send(other, origin, second.action, "Restore to Inbox");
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
    await expect(first.trash).toHaveText("Move to Trash");
    await expect(first.placement).toBeVisible();
    assert.equal(await first.body.textContent(), article.text);
    await first.back.click();
    await expect(first.row).toHaveCount(0);
    await first.filter.selectOption("inbox");
    await expect(first.row).toHaveCount(1);
    await expect(page.locator("#offline-articles li")).toHaveCount(1);
    await first.row.click();
    await expect(first.body).toBeVisible();
    assert.equal(await first.body.textContent(), article.text);
    const stored = await page.request.get(origin + "/v1/items/" + article.id);
    assert.equal(stored.status(), 200);
    assert.deepEqual(await stored.json(), article);
    assert.equal(sends, 2);
    console.log("Trash committed once, retried with identical bytes, reopened offline and restored from a second device.");
  } finally {
    page.off("request", countSend);
    await otherContext.close();
  }
}
