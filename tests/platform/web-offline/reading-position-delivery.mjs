import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const route = "/v2/reading-position/";
const markers = ["woodland", "lighthouse", "waterwheel"];
const paragraph = "雪 😀 cafe\u0301. A gentle wind crosses the meadow.\n\n";
export const positionFixture =
  markers
    .map(
      (marker) =>
        paragraph.repeat(64) + `雪 😀 cafe\u0301 ${marker} by the river.\n\n`,
    )
    .join("") + paragraph.repeat(64);

// Track real browser requests and replies from before navigation or sign-in.
export function observePositions(page, origin) {
  let verified = false;
  const calls = [];
  const active = new Set();
  let lastActivity = performance.now();
  page.on("request", (request) => {
    if (!request.url().startsWith(origin + "/")) return;
    active.add(request);
    lastActivity = performance.now();
    const path = request.url().slice(origin.length);
    if (request.url() === origin + "/v1/session") verified = false;
    if (request.url().startsWith(origin + route))
      calls.push({ path, verified });
  });
  const completed = (request) => {
    if (active.delete(request)) lastActivity = performance.now();
  };
  page.on("requestfinished", completed);
  page.on("requestfailed", completed);
  page.on("response", (response) => {
    if (
      response.url() === origin + "/v1/session" &&
      response.status() === 200 &&
      !response.fromServiceWorker()
    )
      verified = true;
  });
  return {
    calls,
    quiet: () => active.size === 0 && performance.now() - lastActivity >= 250,
    sets: () => calls.filter((call) => call.path === route + "set"),
    clearVerification() {
      verified = false;
    },
  };
}

function view(page, article, requests) {
  const articles = page.locator("#offline-articles");
  return {
    page,
    requests,
    sync: page.getByRole("checkbox", {
      name: "Sync reading positions",
      exact: true,
    }),
    status: page.locator("#reading-positions-status"),
    resume: articles.getByRole("button", {
      name: "Resume from other device",
      exact: true,
    }),
    stay: articles.getByRole("button", { name: "Stay here", exact: true }),
    body: articles.locator(".article-text"),
    star: articles.locator(".folio-favorite"),
    async reading() {
      await expect(
        articles.getByRole("heading", { name: article.title, exact: true }),
      ).toBeVisible();
      await expect(this.body).toBeVisible();
      assert.ok(
        (await this.body.textContent()) === article.text,
        "The plaintext was not changed",
      );
      assert.equal(
        await this.body.evaluate((node) => node.childNodes.length),
        1,
      );
    },
    async open() {
      await articles
        .getByRole("button", { name: new RegExp(article.title, "u") })
        .click();
      await this.reading();
    },
    async back() {
      await articles.getByRole("button", { name: /Back to articles/u }).click();
    },
  };
}

async function consent(reader, enabled) {
  const { page, sync, status } = reader;
  await expect(sync).toHaveAttribute("id", "sync-reading-positions");
  await expect(sync).toHaveAccessibleDescription(
    /after|future|subsequent|new movements|from now/iu,
  );
  await expect(sync).toHaveAccessibleDescription(/library/iu);
  const description = await sync.getAttribute("aria-describedby");
  assert.ok(
    description,
    "The position checkbox identifies a visible consent explanation",
  );
  for (const id of description.split(/\s+/u))
    await expect(page.locator(`[id="${id}"]`)).toBeVisible();
  await sync.setChecked(enabled);
  await expect(sync).toBeChecked({ checked: enabled });
  await expect(status).toBeVisible();
  assert.ok(
    await status.evaluate(
      (node) =>
        ["status", "alert"].includes(node.getAttribute("role")) ||
        ["polite", "assertive"].includes(node.getAttribute("aria-live")) ||
        node.tagName === "OUTPUT",
    ),
    "Position status announces updates in a live region",
  );
  await expect(page.locator("#automatic-downloads")).not.toBeChecked();
  await expect(page.locator("#sync-favorites")).not.toBeChecked();
}

async function nearStart(reader, article, marker) {
  const index = article.text.indexOf(marker);
  assert.ok(index >= 0 && index === article.text.lastIndexOf(marker));
  await expect
    .poll(
      () =>
        reader.body.evaluate(
          (node, { index, size }) => {
            const range = document.createRange();
            range.setStart(node.firstChild, index);
            range.setEnd(node.firstChild, index + size);
            const text = range.getBoundingClientRect();
            const box = node.getBoundingClientRect();
            const top = box.top + node.clientTop;
            const line = parseFloat(getComputedStyle(node).lineHeight);
            return (
              text.bottom > top &&
              text.top < top + node.clientHeight &&
              Math.abs(text.top - top) <= line
            );
          },
          { index, size: marker.length },
        ),
      { message: "The unique passage is at the start of the reading viewport" },
    )
    .toBe(true);
}

async function seek(reader, article, marker) {
  const find = reader.page.locator(".article-find");
  const summary = find.locator("summary");
  await summary.click();
  const input = find.getByLabel("Word or phrase");
  await input.fill(marker);
  await input.press("Enter");
  await expect(find.locator("output")).toContainText("Match 1 of 1");
  await nearStart(reader, article, marker);
  await input.press("Escape");
  await expect(find).not.toHaveAttribute("open");
}

async function settle({ page, requests }) {
  const quiet = () => {
    const since = performance.now();
    return expect
      .poll(() => requests.quiet() && performance.now() - since >= 250, {
        message: "The real same-origin requests have settled",
        timeout: 10_000,
      })
      .toBe(true);
  };
  await quiet();
  // Cover the fifteen-second throttle in steps shorter than the request timeout.
  // Each step must settle real exchanges before advancing the clock further.
  for (let step = 0; step < 4; step++) {
    await page.clock.fastForward(4_000);
    await quiet();
  }
}

function count(requests, expected, message) {
  assert.equal(requests.sets().length, expected, message);
}

function reference(proof) {
  return {
    destination: proof.destination,
    epoch: proof.epoch,
    item: proof.article.id,
    generation: proof.generation,
    digest: createHash("sha256")
      .update(proof.article.text, "utf8")
      .digest("hex"),
  };
}

function scalar(text, marker) {
  const units = text.indexOf(marker);
  const prefix = text.slice(0, units);
  const offset = Array.from(prefix).length;
  assert.ok(
    offset !== units && offset !== Buffer.byteLength(prefix),
    "The fixture distinguishes scalar, UTF-16 and byte offsets",
  );
  return offset;
}

async function wireReply(response, proof, revision, offset, expectedRevision) {
  const { destination, epoch, ...entry } = reference(proof);
  assert.equal(response.status(), 200, "Real position request succeeded");
  assert.equal(response.request().method(), "POST");
  const expected = { destination, epoch, ...entry };
  if (expectedRevision !== undefined)
    Object.assign(expected, { expected_revision: expectedRevision, offset });
  assert.ok(
    isDeepStrictEqual(response.request().postDataJSON(), expected),
    "Position request has the exact identity and scalar fields, with no length",
  );
  assert.ok(
    isDeepStrictEqual(await response.json(), {
      destination,
      epoch,
      entry: { ...entry, revision, offset },
    }),
    "Real position reply has the exact authority, revision and scalar",
  );
}

async function replyAfter(
  reader,
  proof,
  action,
  kind,
  revision,
  offset,
  expectedRevision,
) {
  const [received] = await Promise.all([
    reader.page.waitForResponse(proof.origin + route + kind, {
      timeout: 25_000,
    }),
    Promise.resolve().then(action),
  ]);
  await wireReply(received, proof, revision, offset, expectedRevision);
  await settle(reader);
}

async function secondReader(browser, proof) {
  const other = await browser.newContext();
  try {
    const page = await other.newPage();
    await page.clock.install();
    const requests = observePositions(page, proof.origin);
    await page.goto(proof.origin);
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            (await navigator.serviceWorker.getRegistration())?.active?.state,
        ),
      )
      .toBe("activated");
    await page.reload();
    await expect(page.locator("#session-status")).toHaveText("Signed out.");
    await page.getByLabel("Username").fill(proof.credentials.username);
    await page.getByLabel("Password").fill(proof.credentials.password);
    const [login] = await Promise.all([
      page.waitForResponse(proof.origin + "/v1/login"),
      page.getByRole("button", { name: "Sign in", exact: true }).click(),
    ]);
    assert.equal(login.status(), 200);
    assert.ok(
      (await login.json()).device !== proof.device,
      "The two readers signed in with distinct devices",
    );
    const reader = view(page, proof.article, requests);
    await expect(reader.sync).not.toBeChecked();
    await page.getByRole("button", { name: "Download articles" }).click();
    await expect(page.locator("#download-status")).toHaveText(
      "Available articles downloaded.",
    );
    await reader.open();
    await expect(reader.star).toHaveAttribute("aria-pressed", "false");
    await expect(reader.resume).toBeHidden();
    await settle(reader);
    assert.equal(
      requests.calls.length,
      0,
      "The separate reader must not be enrolled automatically",
    );
    return { other, reader, requests };
  } catch (error) {
    await other.close();
    throw error;
  }
}

async function offlineMove(remote, proof) {
  const { other, reader, requests } = remote;
  const { page } = reader;
  const marker = markers[2];
  const offset = scalar(proof.article.text, marker);
  await other.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  requests.clearVerification();
  const before = requests.calls.length;
  await seek(reader, proof.article, marker);
  await settle(reader);
  const cached = await page.reload();
  assert.ok(
    cached.fromServiceWorker(),
    "Offline position reload uses the packaged worker",
  );
  await expect(page.locator("#session-status")).toContainText(
    "Offline saved account ",
  );
  await reader.open();
  await nearStart(reader, proof.article, marker);
  await settle(reader);
  assert.equal(
    requests.calls.length,
    before,
    "Unverified offline movement does not attempt position requests",
  );
  const start = requests.sets().length;
  await replyAfter(
    reader,
    proof,
    async () => {
      await other.setOffline(false);
      await page.waitForFunction(() => navigator.onLine);
      await page.reload();
      await expect(page.locator("#session-status")).toContainText(
        "Signed in as ",
      );
    },
    "set",
    2,
    offset,
    1,
  );
  const deliveries = requests.sets().slice(start);
  assert.ok(
    deliveries.length && deliveries.every((call) => call.verified),
    "Pending movement is sent only after live session verification",
  );
  await reader.open();
  await nearStart(reader, proof.article, marker);
  await expect(reader.star).toHaveAttribute("aria-pressed", "false");
}

export async function checkPositionDelivery(page, proof) {
  const { article, requests } = proof;
  const reader = view(page, article, requests);
  await expect
    .poll(() => reader.sync.count(), {
      message: "The packaged reader exposes Sync reading positions",
    })
    .toBe(1);
  await expect(reader.sync).not.toBeChecked();
  await settle(reader);
  assert.equal(
    requests.calls.length,
    0,
    "Sign-in, downloading, and opening do not enroll positions",
  );
  await reader.star.click();
  await expect(reader.star).toHaveAttribute("aria-pressed", "true");
  await seek(reader, article, markers[0]);
  await settle(reader);
  assert.equal(
    requests.calls.length,
    0,
    "Local reading movements do not contact the position service",
  );
  await reader.back();
  await replyAfter(
    reader,
    proof,
    async () => {
      await consent(reader, true);
      await reader.open();
    },
    "get",
    0,
    null,
  );
  await nearStart(reader, article, markers[0]);
  count(requests, 0, "Enabling does not upload a preexisting local bookmark");
  const offset = scalar(article.text, markers[1]);
  await replyAfter(
    reader,
    proof,
    () => seek(reader, article, markers[1]),
    "set",
    1,
    offset,
    0,
  );
  await expect(reader.star).toHaveAttribute("aria-pressed", "true");
  const remote = await secondReader(page.context().browser(), proof);
  try {
    const other = remote.reader;
    const before = remote.requests.sets().length;
    await other.back();
    await replyAfter(
      other,
      proof,
      async () => {
        await consent(other, true);
        await other.open();
      },
      "get",
      1,
      offset,
    );
    await expect(other.resume).toBeVisible();
    await expect(other.stay).toBeVisible();
    assert.equal(
      await other.body.evaluate((node) => node.scrollTop),
      0,
      "Receiving a position does not move the second reader",
    );
    await other.resume.click();
    await expect(other.resume).toBeHidden();
    await nearStart(other, article, markers[1]);
    await other.reading();
    await settle(other);
    count(
      remote.requests,
      before,
      "Resume is local and does not submit a position",
    );
    await offlineMove(remote, proof);
  } finally {
    await remote.other.close();
  }
  await reader.back();
  const before = requests.calls.length;
  await consent(reader, false);
  await settle(reader);
  await page.reload();
  await expect(page.locator("#session-status")).toContainText("Signed in as ");
  await expect(reader.sync).not.toBeChecked();
  await reader.open();
  await nearStart(reader, article, markers[1]);
  await expect(reader.star).toHaveAttribute("aria-pressed", "true");
  await seek(reader, article, markers[0]);
  await settle(reader);
  await expect(reader.resume).toBeHidden();
  assert.equal(
    requests.calls.length,
    before,
    "Opt-out persists across reload and subsequent local movement",
  );
  console.log(
    "Isolated readers shared an exact scalar, resumed without writing, delivered an offline movement after verification and stopped after opting out.",
  );
}
