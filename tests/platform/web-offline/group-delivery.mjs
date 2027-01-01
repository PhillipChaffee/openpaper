import assert from "node:assert/strict";
import { checkCompactSelection, checkCompactReview } from "./group-compact.mjs";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const button = (scope, name) =>
  scope.getByRole("button", { name, exact: true });
const titles = (page) => page.locator(".folio-stories .folio-title:visible");
const story = (page, article) =>
  page.locator(".folio-stories").getByRole("button", { name: article.title });
const shelf = (page, name) =>
  button(page.getByRole("navigation", { name: "Library" }), name);

async function download(page) {
  const [feed] = await Promise.all([
    page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/v2/changes",
    ),
    button(page, "Download articles").click(),
  ]);
  assert.equal(feed.status(), 200);
  await expect(page.locator("#download-status")).toHaveText(
    "Available articles downloaded.",
  );
}

async function checkShelves(page, selected, remaining) {
  await shelf(page, "Reading list").click();
  await expect(titles(page)).toHaveText([remaining.title]);
  const viewport = page.viewportSize();
  const filter = page.getByLabel("Show articles");
  await expect(filter).toHaveValue("inbox");
  for (const width of [320, 390]) {
    await page.setViewportSize({ ...viewport, width });
    const toolbar = await page
      .getByRole("group", { name: "Reading status on this device" })
      .boundingBox();
    const row = await page
      .getByRole("listitem")
      .filter({ hasText: remaining.title })
      .boundingBox();
    const picker = await filter.boundingBox();
    assert.ok(
      toolbar && row && picker,
      `Expected visible Inbox controls at ${width}px`,
    );
    assert.ok(
      toolbar.y + toolbar.height <= row.y,
      `Story follows the toolbar at ${width}px`,
    );
    const list = page.locator(".folio-list");
    const between = await list
      .getByRole("button")
      .or(list.getByRole("combobox"))
      .evaluateAll(
        (controls, gap) =>
          controls
            .filter((control) => {
              const box = control.getBoundingClientRect();
              return box.height && box.top < gap.end && box.bottom > gap.start;
            })
            .map((control) => control.textContent),
        { start: toolbar.y + toolbar.height, end: row.y },
      );
    assert.deepEqual(
      between,
      [],
      `No controls separate the toolbar and story at ${width}px`,
    );
    assert.ok(
      picker.y >= row.y + row.height && picker.height >= 44,
      `Show articles follows the story at ${width}px`,
    );
  }
  await page.setViewportSize(viewport);
  await shelf(page, "Archive").click();
  await expect(titles(page)).toHaveCount(selected.length);
  for (const article of selected) {
    await story(page, article).click();
    await expect(
      page.getByRole("heading", { name: article.title, exact: true }),
    ).toBeVisible();
    const body = page.locator(".article-text");
    await expect(body).toBeVisible();
    assert.equal(await body.textContent(), article.text);
    await page.getByRole("button", { name: /Back to articles/u }).click();
  }
}

async function verifyOtherDevice(page, proof, selected) {
  const context = await page.context().browser().newContext();
  try {
    const other = await context.newPage();
    other.setDefaultTimeout(10_000);
    other.setDefaultNavigationTimeout(15_000);
    await other.goto(proof.origin);
    await expect(other.locator("#session-status")).toHaveText("Signed out.");
    await expect
      .poll(() =>
        other.evaluate(
          async () =>
            (await navigator.serviceWorker.getRegistration())?.active?.state,
        ),
      )
      .toBe("activated");
    await other.reload();
    await expect
      .poll(() => other.evaluate(() => !!navigator.serviceWorker.controller))
      .toBe(true);
    await other.getByLabel("Username").fill(proof.credentials.username);
    await other.getByLabel("Password").fill(proof.credentials.password);
    const [login] = await Promise.all([
      other.waitForResponse(proof.origin + "/v1/login"),
      button(other, "Sign in").click(),
    ]);
    assert.equal(login.status(), 200);
    const { device } = await login.json();
    assert.ok(device && device !== proof.device, "A second device signed in");
    await expect(other.locator("#session-status")).toHaveText(
      "Signed in as " + proof.owner,
    );
    await download(other);
    await checkShelves(other, selected, proof.article);
    await context.setOffline(true);
    const offline = await other.reload();
    assert.ok(
      offline.fromServiceWorker(),
      "Second device reopened its installed shell",
    );
    await expect(other.locator("#session-status")).toHaveText(
      "Offline saved account " + proof.owner,
    );
    await checkShelves(other, selected, proof.article);
  } finally {
    await context.close();
  }
}

export async function checkGroupDelivery(page, proof) {
  const selected = [];
  // ID and publication order both put Zulu first. The title sort puts Alpha first.
  for (const [word, id] of [
    ["Zulu", "item:1b85e937-2dd4-4e33-a8e1-84f26f7d954c"],
    ["Alpha", "item:da593e74-6bc4-4589-872e-1311862e7562"],
  ]) {
    const article = {
      id,
      title: word + " field notes from the intercontinental survey expedition",
      url: "https://example.invalid/" + word,
      text: word + " notes from the field.\n",
    };
    const created = await page.request.put(
      proof.origin + "/v1/items/" + article.id,
      {
        data: article,
        headers: { "X-CSRF-Token": proof.csrf },
      },
    );
    assert.equal(created.status(), 200);
    selected.push(article);
  }
  const writes = [];
  const requests = [];
  const readOnlyPosts = new Set([
    "/v2/changes",
    "/v2/folders/names",
    "/v2/favorites/changes",
    "/v2/reading-position/get",
  ]);
  page.on("request", (request) => {
    requests.push(request.method());
    if (
      !["GET", "HEAD", "OPTIONS"].includes(request.method()) &&
      !readOnlyPosts.has(new URL(request.url()).pathname)
    )
      writes.push(request);
  });
  await download(page);
  await page.getByLabel("Order articles").selectOption("title");
  // The displayed order differs from both publication order and click order.
  selected.reverse();
  const [first, last] = selected;
  await expect(titles(page)).toHaveText([
    first.title,
    proof.article.title,
    last.title,
  ]);
  assert.equal(writes.length, 0, "Fixture download and sorting did not write");
  const settingsLink = page.getByRole("link", { name: "Library settings" });
  // Install the observer before the click. The selection toolbar also handles hashchange.
  const navigation = await settingsLink.evaluateHandle((link) => ({
    arrived: new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(10_000);
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
      window.addEventListener(
        "hashchange",
        (event) => {
          if (event.newURL === link.href) resolve();
        },
        { signal },
      );
    }),
  }));
  try {
    await Promise.all([
      navigation.evaluate(({ arrived }) => arrived),
      settingsLink.click(),
    ]);
  } finally {
    await navigation.dispose();
  }
  await expect(page.locator("#library-settings")).toBeFocused();
  const beforeSelection = requests.length;
  const select = button(page, "Select articles");
  await expect(select).toBeVisible();
  await checkCompactSelection(page, select, story(page, first));
  await select.click();
  await button(page, "Select all shown").click();
  const group = page.getByRole("group", { name: "Selected articles" });
  const count = group.getByText(/^\d+ selected$/u);
  await expect(count).toHaveText("3 selected");
  await button(page, "Clear selection").click();
  for (const article of [first, proof.article, last])
    await expect(story(page, article)).toHaveAttribute("aria-pressed", "false");
  // Pick in reverse so click order cannot accidentally satisfy visible order.
  for (const article of [last, first]) {
    await story(page, article).click();
    await expect(story(page, article)).toHaveAttribute("aria-pressed", "true");
  }
  await expect(count).toHaveText("2 selected");
  assert.equal(
    requests.length,
    beforeSelection,
    "Selection used only the downloaded library",
  );
  const endpoint = proof.origin + "/v2/mutations";
  const send = async (action) => {
    const [reply] = await Promise.all([
      page.waitForResponse(
        (r) => r.url() === endpoint && r.request().method() === "POST",
      ),
      action.click(),
    ]);
    return reply;
  };
  const archive = button(group, "Archive");
  const lost = await send(archive);
  assert.equal(lost.status(), 502);
  assert.equal(writes.length, 1);
  const original = lost.request().postDataBuffer();
  const envelope = JSON.parse(original);
  const mutation = JSON.parse(envelope.frame).payload.Mutation;
  const ids = selected.map((article) => article.id);
  assert.deepEqual(mutation.command, {
    command: "SetLifecycle",
    items: ids,
    lifecycle: "Archived",
  });
  assert.deepEqual(
    envelope.generations,
    Object.fromEntries(ids.map((id) => [id, 1])),
  );
  assert.equal(mutation.identity.device, proof.device);
  assert.equal(mutation.identity.sequence, 1);
  const receipt = JSON.parse(proof.loss.first());
  assert.equal(receipt.result, "Accepted");
  assert.equal(receipt.operation, mutation.identity.operation);
  const retry = button(page, "Retry");
  await expect(retry).toBeEnabled();
  await page.reload();
  await expect(retry).toBeEnabled();
  assert.equal(
    writes.length,
    1,
    "Reload retained the pending group without sending it",
  );
  await download(page);
  await expect(titles(page)).toHaveText([proof.article.title]);
  await shelf(page, "Archive").click();
  await expect(titles(page)).toHaveCount(2);
  for (const article of selected)
    await expect(story(page, article)).toBeVisible();
  await shelf(page, "Reading list").click();
  await expect(retry).toBeEnabled();
  const review = page.getByText("Review articles", { exact: true });
  await review.focus();
  await review.press("Enter");
  const details = page.locator("details").filter({ has: review });
  await expect(details.getByRole("listitem")).toHaveText(
    selected.map((article) => article.title),
  );
  assert.equal(
    writes.length,
    1,
    "Download and review left the pending request alone",
  );
  await checkCompactReview(page, review, retry);
  const replay = await send(retry);
  assert.equal(replay.status(), 200);
  assert.ok(
    original.equals(replay.request().postDataBuffer()),
    "Replayed the original POST bytes",
  );
  assert.deepEqual(await replay.json(), receipt);
  await expect(retry).toBeHidden();
  await expect(
    page.getByRole("status", { name: "Selection status" }),
  ).toHaveText("Changes saved.");
  await verifyOtherDevice(page, proof, selected);
  assert.equal(writes.length, 2);
  console.log(
    "One ordered Archive group accepted, explicitly retried, and reopened offline on a second device.",
  );
}
