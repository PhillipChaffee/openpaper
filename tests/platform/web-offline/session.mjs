// Run with the packaged reader and a fresh loopback multi-account Openpaper service.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { extname, resolve, sep } from "node:path";
import {
  chromium,
  expect,
} from "../../../browser/glue/node_modules/playwright/test.mjs";

const api = Number(process.env.OPENPAPER_PORT);
const root = resolve(process.argv[2]);
const types = {
  ".js": "text/javascript",
  ".html": "text/html",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".css": "text/css",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};
const server = createServer(async (req, res) => {
  if (req.url.startsWith("/v1/")) {
    const proxy = request(
      {
        hostname: "127.0.0.1",
        port: api,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (up) => {
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
      },
    );
    proxy.on("error", () => res.writeHead(503).end());
    req.pipe(proxy);
    return;
  }
  const path = resolve(root, "." + (req.url === "/" ? "/index.html" : req.url));
  if (!path.startsWith(root + sep)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(path);
    res.writeHead(200, {
      "content-type": types[extname(path)] ?? "application/octet-stream",
    });
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium",
  args: ["--no-sandbox"],
});
try {
  const unbooted = await browser.newContext({ javaScriptEnabled: false });
  const inert = await unbooted.newPage();
  await inert.goto(origin);
  await expect(inert.locator("#session-login")).toHaveAttribute(
    "method",
    "post",
  );
  await expect(inert.getByLabel("Password")).toBeDisabled();
  await expect(inert.getByLabel("Username")).toBeDisabled();
  await expect(inert.getByRole("button", { name: "Sign in" })).toBeDisabled();
  await unbooted.close();
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  const evidence = {};
  const make = async () => {
    const username = "test-" + randomUUID();
    const password = randomUUID();
    const reply = await page.request.post(origin + "/v1/register", {
      data: { username, password },
    });
    assert.equal(reply.status(), 200);
    return { username, password, owner: (await reply.json()).owner };
  };
  const a = await make(),
    b = await make();
  await page.goto(origin);
  const status = page.locator("#session-status"),
    pending = page.locator("#replica-status"),
    picker = page.locator("#saved-account");
  const login = async (user) => {
    await page.getByLabel("Username").fill(user.username);
    await page.getByLabel("Password").fill(user.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(status).toHaveText("Signed in as " + user.owner);
    await expect(picker).toBeEnabled();
  };
  const logout = async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(status).toHaveText("Signed out.");
    await expect(picker).toHaveCount(0);
    assert.equal(
      (await page.request.get(origin + "/v1/session")).status(),
      401,
    );
  };
  await expect(status).toHaveText("Signed out.");
  await login(a);
  const old = await picker.inputValue();
  await page.getByRole("button", { name: "Create folder" }).click();
  await expect(pending).toContainText("Pending edit operation:");
  const original = await pending.textContent();
  assert.equal((await page.request.post(origin + "/v1/logout")).status(), 403);
  assert.equal(
    await page.evaluate(() => document.cookie.includes("__Host-openpaper")),
    false,
  );
  await page.reload();
  await expect(pending).toHaveText(original);
  const savedA = await page.evaluate(() =>
    localStorage.getItem("openpaper.saved-session"),
  );
  await logout();
  const sibling = await page.context().newPage();
  await sibling.goto(origin);
  await expect(sibling.locator("#session-status")).toHaveText("Signed out.");
  await page.evaluate(
    (oldIdentity) =>
      localStorage.setItem("openpaper.saved-session", oldIdentity),
    savedA,
  );
  await page
    .context()
    .route("**/v1/session", (route) => route.abort("internetdisconnected"));
  await page.getByLabel("Username").fill(b.username);
  await page.getByLabel("Password").fill(b.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  for (const tab of [page, sibling]) {
    await expect(tab.locator("#session-status")).toHaveText(
      "Service unavailable.",
    );
    await expect(tab.locator("#saved-account")).toHaveCount(0);
  }
  assert.equal(
    await page.evaluate(() => localStorage.getItem("openpaper.saved-session")),
    "null",
  );
  await page.context().unroute("**/v1/session");
  await sibling.close();
  await page.reload();
  await expect(status).toHaveText("Signed in as " + b.owner);
  await expect(picker.locator("option")).toHaveCount(2);
  assert.equal(await picker.locator('option[value="' + old + '"]').count(), 0);
  await expect(pending).toHaveText("No pending edits for " + b.owner + ".");
  await logout();
  await login(a);
  const active = await picker.inputValue();
  assert.notEqual(active, old);
  await picker.selectOption(old);
  await expect(pending).toHaveText(original);
  await expect(
    page.getByRole("button", { name: "Create folder" }),
  ).toBeDisabled();
  await picker.selectOption(active);
  await expect(
    page.getByRole("button", { name: "Create folder" }),
  ).toBeEnabled();
  Object.assign(evidence, {
    engine: browser.version(),
    ownerA: a.owner,
    ownerB: b.owner,
    originalReplica: old,
    reloginReplica: active,
    retained: original,
  });
  await logout();
  console.log(JSON.stringify(evidence));
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
