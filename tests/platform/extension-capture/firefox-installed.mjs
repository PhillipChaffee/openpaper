// Qualify temporary installation using Firefox's native WebDriver BiDi endpoint.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { URL, fileURLToPath } from "node:url";

const executable =
  process.env.OPENPAPER_FIREFOX ??
  "/Applications/Firefox.app/Contents/MacOS/firefox";
const extension = fileURLToPath(
  new URL("../../../target/extension/firefox/", import.meta.url),
);
const profile = await mkdtemp(join(tmpdir(), "openpaper-firefox-installed-"));
const addonId = "capture@openpaper.local";
const timeout = 15000;
// The test never forwards requests outside the browser's local process and profile.
const proxy = createServer((_request, response) =>
  response.writeHead(403).end(),
);
proxy.on("connect", (_request, socket) => socket.destroy());

async function bounded(operation, description) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Timed out waiting for " + description)),
          timeout,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function connection(browser) {
  const endpoint = await bounded(
    new Promise((resolve, reject) => {
      let output = "";
      browser.stderr.on("data", (chunk) => {
        output += chunk;
        const match = output.match(
          /WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)/,
        );
        if (match) resolve(match[1] + "/session");
      });
      browser.once("exit", (code) =>
        reject(new Error("Firefox exited before BiDi startup: " + code)),
      );
      browser.once("error", reject);
    }),
    "Firefox BiDi endpoint",
  );
  const socket = new WebSocket(endpoint);
  await bounded(
    new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    }),
    "BiDi connection",
  );
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    const request = pending.get(message.id);
    if (!request) return;
    if (message.type === "error") {
      const error = new Error(message.message);
      error.code = message.error;
      request.reject(error);
    } else request.resolve(message.result);
  });
  return {
    async send(method, params = {}) {
      const id = ++sequence;
      const result = new Promise((resolve, reject) =>
        pending.set(id, { resolve, reject }),
      );
      try {
        socket.send(JSON.stringify({ id, method, params }));
        return await bounded(result, method);
      } finally {
        pending.delete(id);
      }
    },
    close: () => socket.close(),
  };
}

// Firefox's BiDi install command returns the add-on ID, while its URL uses a
// per-profile UUID. Read only that mapping from this disposable profile.
async function extensionUuid() {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const prefs = await readFile(join(profile, "prefs.js"), "utf8");
      const value = prefs.match(
        /^user_pref\("extensions\.webextensions\.uuids", (.*)\);$/m,
      )?.[1];
      if (value) {
        const uuid = JSON.parse(JSON.parse(value))[addonId];
        if (uuid) return uuid;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(100);
  }
  throw new Error("Firefox did not register the temporary add-on UUID");
}

async function probePopup(bidi, context, url) {
  try {
    await bidi.send("browsingContext.navigate", {
      context,
      url,
      wait: "complete",
    });
    console.log(
      "Firefox BiDi allowed extension popup navigation; interactive qualification remains separate.",
    );
  } catch (error) {
    if (
      error.code !== "unsupported operation" ||
      !error.message.includes("not allowed in this context")
    )
      throw error;
    console.log(
      "Firefox BiDi denied extension popup navigation (unsupported operation); browser UI remains a manual check.",
    );
  }
}

let browser, bidi, exited;
try {
  proxy.listen(0, "127.0.0.1");
  await bounded(once(proxy, "listening"), "rejecting loopback proxy");
  const port = proxy.address().port;
  await writeFile(
    join(profile, "user.js"),
    [
      'user_pref("network.proxy.type", 1);',
      'user_pref("network.proxy.http", "127.0.0.1");',
      `user_pref("network.proxy.http_port", ${port});`,
      'user_pref("network.proxy.ssl", "127.0.0.1");',
      `user_pref("network.proxy.ssl_port", ${port});`,
      'user_pref("network.proxy.no_proxies_on", "localhost, 127.0.0.1");',
      'user_pref("browser.startup.homepage", "about:blank");',
      'user_pref("browser.startup.page", 0);',
      "",
    ].join("\n"),
  );
  browser = spawn(
    executable,
    [
      "-headless",
      "-no-remote",
      "-profile",
      profile,
      "--remote-debugging-port",
      "0",
      "-offline",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  exited = new Promise((resolve) => {
    browser.once("exit", resolve);
    browser.once("error", resolve);
  });
  bidi = await connection(browser);
  const session = await bidi.send("session.new", {
    capabilities: { alwaysMatch: {} },
  });
  assert.equal(session.capabilities.browserName, "firefox");
  const { contexts } = await bidi.send("browsingContext.getTree");
  const blank = contexts.find((context) => context.url === "about:blank");
  assert.ok(blank, "Expected a disposable blank tab");
  const network = await bidi.send("script.evaluate", {
    expression: "navigator.onLine",
    target: { context: blank.context },
    awaitPromise: true,
  });
  assert.equal(network.type, "success");
  assert.deepEqual(network.result, { type: "boolean", value: false });
  const { extension: installed } = await bidi.send("webExtension.install", {
    extensionData: { type: "path", path: extension },
  });
  assert.equal(installed, addonId);
  const uuid = await extensionUuid();
  assert.match(uuid, /^[a-f0-9-]{36}$/u);
  await probePopup(bidi, blank.context, `moz-extension://${uuid}/popup.html`);
  await bidi.send("webExtension.uninstall", { extension: addonId });
  console.log(
    "Firefox",
    session.capabilities.browserVersion,
    "accepted and removed the unmodified temporary extension",
    addonId,
  );
  await bidi.send("browser.close");
  await bounded(exited, "Firefox shutdown");
} finally {
  bidi?.close();
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    browser.kill("SIGTERM");
    try {
      await bounded(exited, "Firefox shutdown");
    } catch {
      browser.kill("SIGKILL");
      await bounded(exited, "Firefox termination");
    }
  }
  proxy.closeAllConnections();
  await new Promise((resolve) => proxy.close(resolve));
  await rm(profile, { recursive: true, force: true });
}
