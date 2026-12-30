import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

async function fillForm(page, { username, password }) {
  const form = page.locator("#session-register");
  await page.locator("#session-create-account").click();
  await expect(form.locator('[name="username"]')).toBeFocused();
  await form.locator('[name="username"]').fill(username);
  await form.locator('[name="password"]').fill(password);
  await form.locator('[name="confirmation"]').fill(password);
  await expect(page.locator("#session-login")).toBeHidden();
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
}

async function send(page, url, credentials) {
  await fillForm(page, credentials);
  const [reply] = await Promise.all([
    page.waitForResponse(url),
    page.locator("#session-register-submit").click(),
  ]);
  assert.equal(reply.request().method(), "POST");
  return reply;
}

async function verifyDisclosure(page, code) {
  const factor = page.locator("#session-recovery-code");
  const done = page.locator("#session-recovery-acknowledge");
  await expect(done).toBeFocused();
  await expect(factor).toBeVisible();
  assert.ok(
    code.length === 43 && (await factor.textContent()) === code,
    "Show the one-time code returned by the service",
  );
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await expect(page.locator("#session-register")).toHaveCount(0);
  await done.click();
  await expect(factor).toHaveCount(0);
  await expect(page.locator('#session-login [name="username"]')).toBeFocused();
  await expect(page.locator('#session-login [name="password"]')).toHaveValue(
    "",
  );
  assert.ok(
    await page.evaluate(
      (value) =>
        ![
          location.href,
          document.documentElement.textContent,
          JSON.stringify(localStorage),
          JSON.stringify(sessionStorage),
        ].some((text) => text.includes(value)),
      code,
    ),
    "Dismissed recovery material must leave the document and browser preferences",
  );
}

// The server creates this account, but the new profile never receives the reply.
async function loseRegistrationReply(page, origin, previous) {
  const url = origin + "/v1/register";
  const context = await page.context().browser().newContext();
  try {
    const sender = await context.newPage();
    sender.setDefaultTimeout(10_000);
    const statuses = [];
    await sender.route(url, async (route) => {
      const reply = await route.fetch({ maxRedirects: 0, timeout: 10_000 });
      statuses.push(reply.status());
      await reply.dispose();
      await route.abort("failed");
    });
    await sender.goto(origin);
    const message = sender.locator("#session-status");
    await expect(message).toHaveText("Signed out.");
    await fillForm(sender, previous);
    await sender.locator("#session-register-submit").click();
    await expect(message).toContainText("could not be confirmed");
    await expect(sender.locator("#session-recovery-code")).toHaveCount(0);
    await expect(sender.locator("#session-create-account")).toBeHidden();
    await expect(
      sender.locator('#session-login [name="username"]'),
    ).toHaveValue(previous.username);
    await sender
      .locator('#session-login [name="password"]')
      .fill(previous.password);
    await sender.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(message).toContainText("Signed in as ");
    assert.deepEqual(
      statuses,
      [200],
      "One registration with no automatic retry",
    );
  } finally {
    await context.close();
  }
}

// Use the packaged form on the real loopback server and check both registration policies.
export async function registerInReader(page, origin, credentials, multiple) {
  const url = origin + "/v1/register";
  const status = page.locator("#session-status");
  const count = { register: 0, login: 0 };
  const countCalls = (request) => {
    if (request.url() === url) count.register++;
    if (request.url() === origin + "/v1/login") count.login++;
  };
  await page.setViewportSize({ width: 320, height: 640 });
  await fillForm(page, credentials);
  await page.locator("#session-register-cancel").click();
  await expect(page.locator("#session-register")).toHaveCount(0);
  await expect(page.locator('#session-login [name="password"]')).toHaveValue(
    "",
  );
  const previous = { username: "another-reader", password: randomUUID() };
  if (multiple) await loseRegistrationReply(page, origin, previous);
  page.on("request", countCalls);
  try {
    await fillForm(page, credentials);
    await page
      .locator('#session-register [name="confirmation"]')
      .fill("mismatch");
    await page.locator("#session-register-submit").click();
    await expect(status).toContainText("Passwords must match");
    for (const field of ["password", "confirmation"])
      await expect(
        page.locator('#session-register [name="' + field + '"]'),
      ).toHaveValue("");
    await page.locator("#session-register-cancel").click();
    assert.equal(count.register, 0);
    if (multiple) {
      const duplicate = await send(page, url, previous);
      assert.equal(duplicate.status(), 409);
      await expect(status).toContainText("username is taken");
      await expect(page.locator("#session-create-account")).toBeEnabled();
    }
    const created = await send(page, url, credentials);
    assert.equal(created.status(), 200);
    const { owner, library, recovery_code: code } = await created.json();
    await verifyDisclosure(page, code);
    if (!multiple) {
      await page.reload();
      await expect(status).toHaveText("Signed out.");
      const closed = await send(page, url, previous);
      assert.equal(closed.status(), 403);
      await expect(status).toContainText("Registration is closed");
      await expect(page.locator("#session-create-account")).toBeHidden();
    }
    assert.deepEqual(count, { register: 2, login: 0 });
    console.log(
      multiple
        ? "A taken name allows a fresh choice without a reload."
        : "The first account closes single-user registration.",
    );
    return { owner, library };
  } finally {
    page.off("request", countCalls);
  }
}
