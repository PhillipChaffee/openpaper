import assert from "node:assert/strict";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

function reader(page, article) {
  const panel = page.locator("#offline-articles");
  return {
    panel,
    target: panel.locator("#article-move-target"),
    send: panel.locator(".article-move"),
    filter: panel.locator("#article-folder-filter"),
    row: panel.getByRole("button", { name: article.title }),
    back: panel.getByRole("button", { name: /Back to articles/u }),
    body: panel.locator(".article-text"),
  };
}

async function checkOpen(controls, article) {
  await expect(
    controls.panel.getByRole("heading", { name: article.title, exact: true }),
  ).toBeVisible();
  await expect(controls.body).toBeVisible();
  assert.equal(await controls.body.textContent(), article.text);
}

async function checkFilters(controls, folders, placement) {
  for (const value of ["all", "root", ...folders]) {
    await controls.filter.selectOption(value);
    await expect(controls.filter).toHaveValue(value);
    await expect(controls.row).toHaveCount(
      value === "all" || value === placement ? 1 : 0,
    );
  }
}

async function move(page, proof, device, sequence, target, postOnClick) {
  const controls = reader(page, proof.article);
  await checkOpen(controls, proof.article);
  await controls.target.selectOption(target);
  await expect(controls.send).toHaveAccessibleName("Move article");
  const { reply, bytes } = await postOnClick(
    page,
    controls.send,
    proof.origin + "/v2/mutations",
  );
  assert.equal(reply.status(), 200);
  const wrapper = JSON.parse(bytes);
  assert.deepEqual(wrapper.generations, { [proof.article.id]: 1 });
  const mutation = JSON.parse(wrapper.frame).payload.Mutation;
  assert.deepEqual(mutation.command, {
    command: "Move",
    items: [proof.article.id],
    folder: target === "Root" ? null : target,
  });
  assert.deepEqual(mutation.identity.destination, proof.destination);
  assert.equal(mutation.identity.device, device);
  assert.equal(mutation.identity.sequence, sequence);
  assert.deepEqual(await reply.json(), {
    operation: mutation.identity.operation,
    payload_hash: mutation.payload_hash,
    result: "Accepted",
  });
  await expect(controls.target).toHaveValue(target);
  await checkOpen(controls, proof.article);
}

async function signIn(page, proof) {
  await page.goto(proof.origin);
  await expect(page.locator("#session-status")).toHaveText("Signed out.");
  await page.getByLabel("Username").fill(proof.credentials.username);
  await page.getByLabel("Password").fill(proof.credentials.password);
  const [login] = await Promise.all([
    page.waitForResponse(proof.origin + "/v1/login"),
    page.getByRole("button", { name: "Sign in", exact: true }).click(),
  ]);
  assert.equal(login.status(), 200);
  const { device } = await login.json();
  assert.ok(
    device && device !== proof.device,
    "Expected an independent reader device",
  );
  await expect(page.locator("#session-status")).toHaveText(
    "Signed in as " + proof.destination.account,
  );
  return device;
}

export async function checkArticleMoves(page, proof, folders, postOnClick) {
  const first = reader(page, proof.article);
  const folder = folders[1];
  await expect(first.target).toHaveValue("Root");
  await move(page, proof, proof.device, 5, folder, postOnClick);
  await first.back.click();
  await checkFilters(first, folders, folder);
  await first.row.click();
  await expect(first.target).toHaveValue(folder);

  const other = await page.context().browser().newContext();
  try {
    const second = await other.newPage();
    second.setDefaultTimeout(10_000);
    second.setDefaultNavigationTimeout(15_000);
    const device = await signIn(second, proof);
    const controls = reader(second, proof.article);
    const download = second.locator("#download-articles");
    const [feed] = await Promise.all([
      second.waitForResponse(proof.origin + "/v2/changes"),
      download.click(),
    ]);
    assert.equal(feed.status(), 200);
    await expect(second.locator("#download-status")).toHaveText(
      "Available articles downloaded.",
    );
    await checkFilters(controls, folders, folder);
    await controls.row.click();
    await checkOpen(controls, proof.article);
    await expect(controls.target).toHaveValue(folder);
    // The worker does not claim its install client. Reopen online before disconnecting.
    await expect
      .poll(() =>
        second.evaluate(
          async () =>
            (await navigator.serviceWorker.getRegistration())?.active?.state,
        ),
      )
      .toBe("activated");
    await second.reload();
    await expect
      .poll(() =>
        second.evaluate(() => Boolean(navigator.serviceWorker.controller)),
      )
      .toBe(true);
    await other.setOffline(true);
    const reload = await second.reload();
    assert.ok(
      reload?.fromServiceWorker(),
      "The empty profile's own installed worker served the offline shell",
    );
    await expect(second.locator("#session-status")).toHaveText(
      "Offline saved account " + proof.destination.account,
    );
    await expect(download).toBeDisabled();
    await checkFilters(controls, folders, folder);
    await controls.row.click();
    await checkOpen(controls, proof.article);
    await expect(controls.send).toBeHidden();

    await other.setOffline(false);
    await second.reload();
    await expect(second.locator("#session-status")).toHaveText(
      "Signed in as " + proof.destination.account,
    );
    await controls.filter.selectOption(folder);
    await controls.row.click();
    await expect(controls.target).toHaveValue(folder);
    await move(second, proof, device, 1, "Root", postOnClick);
    await page.locator("#download-articles").click();
    await expect(first.target).toHaveValue("Root");
    await checkOpen(first, proof.article);
    await first.back.click();
    await checkFilters(first, folders, "root");
    await first.filter.selectOption("root");
    await first.row.click();
    await checkOpen(first, proof.article);
    console.log(
      "A second reader verified folder membership offline, then moved the article back to the root.",
    );
  } finally {
    await other.close();
  }
}
