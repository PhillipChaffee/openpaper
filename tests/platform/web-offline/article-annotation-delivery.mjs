import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

const route = "/v2/article-annotations/";
const passage = "Literal <b>markup</b> & accents cafe\u0301.";
const saved = "Saved by the first reader <strong>雪</strong> & 😀";
const draft = "Unsaved draft on this reader";
const paused = "Edited while paused\nSecond line";
const localVersion = "This browser <em>version</em>\n雪";
const remoteVersion = "Server <strong>version</strong> & 😀";

export function observeAnnotations(context, origin) {
  const calls = [];
  const replies = [];
  const matches = (request) => request.url().startsWith(origin + route);
  context.on("request", (request) => {
    if (matches(request)) calls.push(request);
  });
  context.on("response", (response) => {
    if (matches(response.request())) replies.push(response);
  });
  return { calls, replies };
}

function reader(page, proof, requests) {
  const highlights = page.locator(".article-highlights");
  const controls = highlights.locator(".article-annotation-controls");
  return {
    page,
    proof,
    requests,
    body: page.locator(".article-text"),
    highlights,
    controls,
    summary: controls.locator(":scope > summary"),
    rows: highlights.locator(":scope > ol > li"),
    editor: highlights.getByRole("textbox", { name: "Note", exact: true }),
    status: controls.getByRole("status"),
  };
}

function button(root, name) {
  return root.getByRole("button", { name, exact: true });
}

async function openArticle(view) {
  await view.page
    .locator("#offline-articles")
    .getByRole("button", { name: view.proof.article.title, exact: false })
    .click();
  await expect(view.body).toBeVisible();
  assert.ok(
    (await view.body.textContent()) === view.proof.article.text,
    "Both readers opened the same downloaded plaintext",
  );
}

async function openHighlights(view) {
  const summary = view.highlights.locator(":scope > summary");
  await expect(summary).toHaveAccessibleName("Highlights and notes");
  if (!(await view.highlights.evaluate((node) => node.open)))
    await summary.click();
}

async function openSync(view, mode) {
  await expect(
    view.controls,
    "Article details include private note sync",
  ).toHaveCount(1);
  await expect(view.summary).toHaveAccessibleName("Note sync · " + mode);
  await expect(view.controls).toHaveJSProperty("open", false);
  await view.summary.click();
  await expect(view.controls).toHaveJSProperty("open", true);
  await expect(
    view.controls.getByText("Drafts stay local.", { exact: false }),
  ).toBeVisible();
  await expect(
    view.controls.getByText("Each browser needs to opt in separately.", {
      exact: false,
    }),
  ).toBeVisible();
  await expect(
    view.controls.getByText("Pausing leaves existing copies in both places.", {
      exact: false,
    }),
  ).toBeVisible();
}

async function literal(locator, value) {
  await expect(locator).toBeVisible();
  await expect
    .poll(async () => (await locator.textContent()) === value)
    .toBe(true);
  await expect(locator.locator("*")).toHaveCount(0);
}

async function savedNote(view, value) {
  await expect(view.rows).toHaveCount(1);
  await literal(view.rows.locator("blockquote"), passage);
  await literal(view.rows.locator(".article-highlight-note"), value);
}

async function empty(view) {
  await expect(view.highlights).toContainText("No highlights yet.");
  await expect(view.rows).toHaveCount(0);
}

async function edit(view, action, value) {
  await button(view.rows, action).click();
  await view.editor.fill(value);
  await button(view.highlights, "Save note").click();
  await savedNote(view, value);
  await expect(view.editor).toHaveCount(0);
}

async function savePassage(view) {
  const offset = view.proof.article.text.indexOf(passage);
  assert.ok(offset >= 0);
  await view.body.evaluate(
    (node, { offset, length }) => {
      const text = node.firstChild;
      node.focus();
      node.scrollIntoView({ block: "center" });
      document
        .getSelection()
        .setBaseAndExtent(text, offset, text, offset + length);
    },
    { offset, length: passage.length },
  );
  assert.ok(
    (await view.page.evaluate(() => document.getSelection().toString())) ===
      passage,
    "The native selection contains the intended exact passage",
  );
  await button(view.page, "Highlight selection").click();
  await expect(
    view.page.locator(".article-highlight-context").getByRole("status"),
  ).toHaveText("Highlight saved on this device.");
  await openHighlights(view);
  await expect(view.rows).toHaveCount(1);
  await edit(view, "Add note", saved);
  await button(view.rows, "Edit note").click();
  await view.editor.fill(draft);
}

async function signInOther(context, proof) {
  const requests = observeAnnotations(context, proof.origin);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.setDefaultNavigationTimeout(15_000);
  await page.goto(proof.origin);
  await expect(page.locator("#session-status")).toHaveText("Signed out.");
  await page.getByLabel("Username").fill(proof.credentials.username);
  await page.getByLabel("Password").fill(proof.credentials.password);
  const [login] = await Promise.all([
    page.waitForResponse(proof.origin + "/v1/login"),
    button(page, "Sign in").click(),
  ]);
  assert.equal(login.status(), 200);
  assert.ok(
    (await login.json()).device !== proof.device,
    "Independent device session",
  );
  await expect(page.locator("#session-status")).toContainText("Signed in as ");
  await button(page, "Download articles").click();
  await expect(page.locator("#download-status")).toHaveText(
    "Available articles downloaded.",
  );
  await expect(page.locator("#offline-articles")).toContainText(
    "1 confirmed article.",
  );
  const view = reader(page, proof, requests);
  await openArticle(view);
  await openHighlights(view);
  await empty(view);
  return view;
}

function scopeMatches(value, proof) {
  return (
    isDeepStrictEqual(value.destination, proof.destination) &&
    value.epoch === proof.epoch &&
    value.item === proof.article.id &&
    value.generation === proof.generation &&
    value.digest === proof.digest
  );
}

function spanMatches(value, proof) {
  const start = Array.from(
    proof.article.text.slice(0, proof.article.text.indexOf(passage)),
  ).length;
  return (
    value.start === start && value.end === start + Array.from(passage).length
  );
}

function realReply(response, view, operation) {
  return (
    response.url() === view.proof.origin + route + operation &&
    response.request().method() === "POST" &&
    response.status() === 200 &&
    !response.fromServiceWorker()
  );
}

async function serverEntry(view, since, operation, value, id) {
  let found;
  await expect
    .poll(
      async () => {
        for (const response of view.requests.replies.slice(since)) {
          if (!realReply(response, view, operation)) continue;
          const request = response.request().postDataJSON();
          const body = await response.json();
          if (
            !scopeMatches(request, view.proof) ||
            !scopeMatches(body, view.proof)
          )
            continue;
          const entries = operation === "set" ? [body.entry] : body.entries;
          found = entries.find(
            (entry) =>
              entry.note === value &&
              (!id || entry.id === id) &&
              spanMatches(entry, view.proof) &&
              entry.revision > 0,
          );
          if (!found) continue;
          if (operation === "changes") return found.revision > request.after;
          if (
            request.note === value &&
            request.id === found.id &&
            spanMatches(request, view.proof) &&
            found.revision > request.expected_revision
          )
            return true;
        }
        return false;
      },
      {
        message: `The real service acknowledged the selected ${operation} version`,
      },
    )
    .toBe(true);
  return found;
}

async function upToDate(view) {
  await expect(view.summary).toHaveAccessibleName("Note sync · On");
  await expect(view.status).toHaveText("Notes are up to date.");
}

async function syncNow(view) {
  const [response] = await Promise.all([
    view.page.waitForResponse((response) =>
      realReply(response, view, "changes"),
    ),
    button(view.controls, "Sync now").click(),
  ]);
  assert.ok(
    scopeMatches(await response.json(), view.proof),
    "Explicit sync checked the selected article",
  );
  await upToDate(view);
}

function noCalls(view, since, message) {
  assert.equal(view.requests.calls.length, since, message);
}

async function enableBoth(first, second) {
  await openSync(first, "Off");
  noCalls(first, 0, "Opening private sync controls does not grant consent");
  await button(first.controls, "Enable note sync").click();
  const entry = await serverEntry(first, 0, "set", saved);
  await upToDate(first);
  const sets = first.requests.calls.filter(
    (request) => request.url() === first.proof.origin + route + "set",
  );
  assert.ok(
    sets.length &&
      sets.every((request) => {
        const payload = request.postDataJSON();
        return (
          payload.note === saved &&
          payload.expected_revision === 0 &&
          payload.id === entry.id
        );
      }),
    "The enrolled browser uploaded only the saved note",
  );
  await savedNote(first, saved);
  await expect(first.editor).toBeVisible();
  await expect
    .poll(async () => (await first.editor.inputValue()) === draft)
    .toBe(true);
  await button(first.highlights, "Cancel").click();
  await empty(second);
  noCalls(
    second,
    0,
    "The other browser cannot request shared notes until its own consent",
  );
  await openSync(second, "Off");
  noCalls(second, 0, "Viewing the second disclosure is still local");
  await button(second.controls, "Enable note sync").click();
  await serverEntry(second, 0, "changes", saved, entry.id);
  await savedNote(second, saved);
  await upToDate(second);
  await syncNow(second);
  await savedNote(second, saved);
  return entry.id;
}

async function pause(first, current) {
  const since = first.requests.calls.length;
  await button(first.controls, "Pause note sync").click();
  await expect(first.summary).toHaveAccessibleName("Note sync · Paused");
  await savedNote(first, current);
  noCalls(first, since, "Pausing requires no annotation request");
  return since;
}

async function reloadPaused(first, value) {
  await first.page.reload();
  await expect(first.page.locator("#session-status")).toContainText(
    "Signed in as ",
  );
  await openArticle(first);
  await openHighlights(first);
  await openSync(first, "Paused");
  await savedNote(first, value);
}

async function resumeEdit(first, second, id) {
  const count = await pause(first, saved);
  await syncNow(second);
  await savedNote(second, saved);
  await edit(first, "Edit note", paused);
  await reloadPaused(first, paused);
  await syncNow(second);
  await savedNote(second, saved);
  noCalls(first, count, "Pausing and reloading keep saved changes local");
  const since = first.requests.replies.length;
  await button(first.controls, "Resume note sync").click();
  await serverEntry(first, since, "set", paused, id);
  await upToDate(first);
  await syncNow(second);
  await savedNote(second, paused);
}

async function resolveConflict(first, second, id) {
  const count = await pause(first, paused);
  await edit(first, "Edit note", localVersion);
  const sinceRemote = second.requests.replies.length;
  await edit(second, "Edit note", remoteVersion);
  await serverEntry(second, sinceRemote, "set", remoteVersion, id);
  await upToDate(second);
  noCalls(first, count, "Independent edits do not leave the paused reader");
  await button(first.controls, "Resume note sync").click();
  await expect(first.summary).toHaveAccessibleName(
    "Note sync · Review changes",
  );
  const review = first.controls.locator(".article-annotation-review");
  await expect(review.locator("p").first()).toHaveText("Review changes");
  await literal(review.locator("blockquote"), passage);
  const sources = review.locator(".article-annotation-source");
  await expect(sources).toHaveText([
    "This browser · Saved note",
    "Library server · Saved note",
  ]);
  const versions = review.locator(".article-highlight-note");
  await expect(versions).toHaveCount(2);
  await literal(versions.first(), localVersion);
  await literal(versions.last(), remoteVersion);
  await savedNote(first, localVersion);
  await syncNow(second);
  await savedNote(second, remoteVersion);
  await expect(button(review, "Keep the server’s version")).toBeEnabled();
  const sinceLocal = first.requests.replies.length;
  await button(review, "Keep this browser’s version").click();
  await serverEntry(first, sinceLocal, "set", localVersion, id);
  await upToDate(first);
  await expect(review).toBeHidden();
  await savedNote(first, localVersion);
  await syncNow(second);
  await savedNote(second, localVersion);
}

export async function checkAnnotationSync(page, proof) {
  const scope = {
    ...proof,
    digest: createHash("sha256")
      .update(proof.article.text, "utf8")
      .digest("hex"),
  };
  const first = reader(page, scope, proof.requests);
  await openHighlights(first);
  await empty(first);
  await savePassage(first);
  const context = await page.context().browser().newContext();
  try {
    const second = await signInOther(context, scope);
    noCalls(first, 0, "Local selections and notes made no annotation requests");
    noCalls(
      second,
      0,
      "The second browser made no annotation requests before consent",
    );
    console.log(
      "Two isolated readers: saved local selection and confirmed no annotation traffic before consent.",
    );
    const id = await enableBoth(first, second);
    await resumeEdit(first, second, id);
    await resolveConflict(first, second, id);
  } finally {
    await context.close();
  }
  console.log(
    "Two readers explicitly enabled saved-note sharing, paused and resumed edits, and resolved divergent saved versions.",
  );
}
