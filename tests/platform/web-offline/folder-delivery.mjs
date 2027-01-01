import { checkTabOrder } from "./list-tab-order.mjs";
import { checkArticleMoves } from "./article-move.mjs";
import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const operations = ["99", "11"].map(
  (suffix) => "operation:550e8400-e29b-41d4-a716-4466554400" + suffix,
);
const folders = ["31", "32"].map(
  (suffix) => "folder:550e8400-e29b-41d4-a716-4466554400" + suffix,
);

// Author using the shipped adapter so the request, revision and receipt all
// come from Wasm. Reverse lexical order exposes selection by IndexedDB key.
async function seed(page, destination, device) {
  return page.evaluate(
    async ({ destination, device, operations, folders }) => {
      const { openStore } = await import("./storage.js");
      const { applyEdit, selectReplica } = await import("./web.js");
      const local = document.querySelector("#saved-account").value;
      const choice = { local, destination };
      const db = await openStore("openpaper", () => {});
      const originals = [];
      try {
        for (const [index, operation] of operations.entries()) {
          const { binding, generation } = await selectReplica(
            db,
            choice,
            operation,
          );
          if (binding.last_sequence !== index || binding.device !== device)
            throw Error("Expected the fresh signed-in authoring device");
          await applyEdit(db, {
            library: local,
            expectedGeneration: generation,
            binding,
            command: { command: "CreateFolder", folder: folders[index] },
            identity: {
              destination,
              epoch: binding.epoch,
              incarnation: binding.incarnation,
              device,
              sequence: index + 1,
              operation,
              base: [],
            },
          });
          const { pending } = await selectReplica(db, choice, operation);
          if (
            !(pending.bytes instanceof Uint8Array) ||
            pending.bytes.length > 8192
          )
            throw Error("Expected bounded original folder bytes");
          originals.push(Array.from(pending.bytes));
        }
        return originals;
      } finally {
        db.close();
      }
    },
    { destination, device, operations, folders },
  );
}

async function postOnClick(page, button, url) {
  const [reply] = await Promise.all([
    page.waitForResponse(
      (r) => r.url() === url && r.request().method() === "POST",
    ),
    button.click(),
  ]);
  const bytes = reply.request().postDataBuffer();
  assert.ok(bytes && bytes.length < 8192, "Expected a bounded mutation");
  return { reply, bytes };
}

async function changeLifecycle(
  page,
  { origin, article, device },
  lifecycle,
  sequence,
) {
  const action = page.locator(".article-archive");
  const archived = lifecycle === "Archived";
  await expect(action).toHaveText(archived ? "Archive" : "Move to Inbox");
  const { reply, bytes } = await postOnClick(
    page,
    action,
    origin + "/v2/mutations",
  );
  assert.equal(reply.status(), 200);
  const wrapper = JSON.parse(bytes);
  assert.deepEqual(wrapper.generations, { [article.id]: 1 });
  const mutation = JSON.parse(wrapper.frame).payload.Mutation;
  assert.deepEqual(mutation.command, {
    command: "SetLifecycle",
    items: [article.id],
    lifecycle,
  });
  assert.equal(mutation.identity.sequence, sequence);
  assert.equal(mutation.identity.device, device);
  assert.deepEqual(await reply.json(), {
    operation: mutation.identity.operation,
    payload_hash: mutation.payload_hash,
    result: "Accepted",
  });
  const marker = page.locator("#offline-articles .article-lifecycle");
  if (archived) {
    await expect(marker).toBeVisible();
    await expect(marker).toHaveText("Archived");
  } else await expect(marker).toBeHidden();
  await expect(action).toHaveText(archived ? "Move to Inbox" : "Archive");
}

export async function checkFolderDelivery(page, proof) {
  const { origin, destination, device, csrf, epoch, article, loss } = proof;
  const url = origin + "/v1/mutations";
  const button = page.locator("#folder-send");
  const status = page.locator("#folder-status");
  const attempts = [];
  const record = (request) => {
    if (request.url() === url && request.method() === "POST")
      attempts.push(request);
  };
  const context = page.context();
  context.on("request", record);
  const stale = await context.newPage();
  try {
    const originals = (await seed(page, destination, device)).map((bytes) =>
      Buffer.from(bytes),
    );
    const receipts = originals.map((bytes, index) => {
      const mutation = JSON.parse(bytes).payload.Mutation;
      assert.equal(mutation.identity.operation, operations[index]);
      assert.equal(mutation.identity.sequence, index + 1);
      assert.equal(mutation.identity.device, device);
      assert.deepEqual(mutation.command, {
        command: "CreateFolder",
        folder: folders[index],
      });
      return {
        operation: operations[index],
        payload_hash: mutation.payload_hash,
        result: "Accepted",
      };
    });
    await page.reload();
    await expect(page.locator("#folder-recovery")).toBeVisible();
    const first = "Folder change 1 is ready to send.";
    await expect(status).toHaveText(first);
    await stale.goto(origin);
    await expect(stale.locator("#folder-status")).toHaveText(first);
    assert.equal(attempts.length, 0, "Opening either tab must not send");
    const lost = await postOnClick(page, button, url);
    assert.ok(lost.bytes.equals(originals[0]));
    assert.equal(lost.reply.status(), 502);
    assert.deepEqual(JSON.parse(loss.first()), receipts[0]);
    await expect(status).toHaveText(
      "No confirmation for folder change 1. Send it again to retry.",
    );
    await page.reload();
    await expect(status).toHaveText(first);
    assert.equal(attempts.length, 1, "No automatic retry after reload");
    const retry = await postOnClick(page, button, url);
    assert.equal(retry.reply.status(), 200);
    assert.ok(
      retry.bytes.equals(lost.bytes),
      "Retry changed the original request",
    );
    assert.deepEqual(await retry.reply.json(), receipts[0]);
    await expect(status).toHaveText("Folder change 2 is ready to send.");
    await expect(stale.locator("#folder-status")).toHaveText(first);
    await stale.locator("#folder-send").click();
    await expect(stale.locator("#folder-status")).toHaveText(
      "The queue changed. Folder change 2 is ready to send.",
    );
    assert.equal(
      attempts.length,
      2,
      "A stale first-folder button must not send the next folder",
    );
    await button.focus();
    const second = await postOnClick(page, button, url);
    assert.equal(second.reply.status(), 200);
    assert.ok(second.bytes.equals(originals[1]));
    assert.deepEqual(await second.reply.json(), receipts[1]);
    await expect(status).toHaveText("Folder saved.");
    await expect(button).toBeHidden();
    await expect(status).toBeFocused();

    const feed = await page.request.post(origin + "/v2/changes", {
      headers: { "X-CSRF-Token": csrf },
      data: { epoch },
    });
    assert.equal(feed.status(), 200);
    const { events, high_water } = await feed.json();
    assert.equal(events.at(-1).position, high_water);
    const creates = events.filter(
      (event) =>
        event.action === "typed" &&
        (event.record.effect?.command === "CreateFolder" ||
          operations.includes(event.record.outcome.operation)),
    );
    assert.deepEqual(
      creates.map(({ record }) => [record.effect?.folder, record.outcome]),
      folders.map((folder, index) => [folder, receipts[index]]),
    );
    const story = page
      .locator("#offline-articles")
      .getByRole("button", { name: article.title });
    const picker = page.locator("#article-folder-filter");
    const order = page.getByRole("combobox", { name: "Order articles" });
    const select = page.getByRole("button", {
      name: "Select articles",
      exact: true,
    });
    await expect(picker).toHaveValue("all");
    const viewport = page.viewportSize();
    for (const width of [320, 390, 761]) {
      await page.setViewportSize({ ...viewport, width });
      // Let the breakpoint listener place the controls before measuring both boxes.
      await page.evaluate(() => new Promise(requestAnimationFrame));
      const row = await story.boundingBox();
      const folder = await picker.boundingBox();
      assert.ok(row && folder, `Story and folder picker visible at ${width}px`);
      if (width <= 760) {
        assert.ok(
          folder.y >= row.y + row.height && folder.height >= 44,
          `Neutral folder picker below story at ${width}px`,
        );
        await checkTabOrder(page, story, order, select, picker);
        await picker.focus();
        await picker.selectOption("root");
        await expect(picker).toBeFocused();
        const active = await picker.boundingBox();
        const filtered = await story.boundingBox();
        assert.ok(
          active && filtered && active.y + active.height <= filtered.y,
          `Active folder picker above story at ${width}px`,
        );
        await checkTabOrder(page, picker, story, order, select);
        await picker.selectOption("all");
        await expect(picker).toBeFocused();
      } else {
        assert.ok(
          folder.y + folder.height <= row.y && folder.height >= 40,
          "Desktop folder picker above story",
        );
        await checkTabOrder(page, picker, story);
      }
    }
    await page.setViewportSize(viewport);
    await story.click();
    await changeLifecycle(page, proof, "Archived", 3);
    await changeLifecycle(page, proof, "Inbox", 4);
    await checkArticleMoves(page, proof, folders, postOnClick);
    assert.equal(attempts.length, 3);
    console.log(
      "Two folders committed once in authoring order. Archive and restore used the next two device sequences.",
    );
  } finally {
    context.off("request", record);
    await stale.close();
  }
}
