// Package the accepted reader with a content-addressed service-worker manifest.
import { execFileSync } from "node:child_process";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const app = new URL("target/offline-reader/", root);
execFileSync(
  process.execPath,
  [fileURLToPath(new URL("crates/ui/build-reader.mts", root))],
  { stdio: "inherit" },
);
const source = new URL("crates/ui/dist/", root);
await mkdir(app, { recursive: true });
const names = (await readdir(source, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => {
    const prefix = fileURLToPath(source);
    return relative(prefix, join(entry.parentPath, entry.name));
  })
  .filter((name) => !name.endsWith(".d.ts"))
  .sort();
for (const name of names) {
  await mkdir(new URL("./", new URL(name, app)), { recursive: true });
  await cp(new URL(name, source), new URL(name, app));
}
const sources = [
  "storage",
  "web",
  "account-picker",
  "account-actions",
  "session",
  "session-ui",
];
const generated = ["openpaper_browser.js", "openpaper_browser_bg.wasm"];
const modules = [...sources.map((name) => name + ".js"), ...generated];
for (const name of generated)
  await cp(new URL("target/browser-store/" + name, root), new URL(name, app));
for (const name of sources) {
  const text = stripTypeScriptTypes(
    await readFile(new URL("src/" + name + ".ts", import.meta.url), "utf8"),
  )
    .replace('"./session"', '"./session.js"')
    .replace('"./account-picker"', '"./account-picker.js"')
    .replace('"./account-actions"', '"./account-actions.js"')
    .replace('"./web"', '"./web.js"')
    .replace('"./storage"', '"./storage.js"')
    .replace(
      '"../../../target/browser-store/openpaper_browser"',
      '"./openpaper_browser.js"',
    );
  await writeFile(new URL(name + ".js", app), text);
}
const index = new URL("index.html", app);
await writeFile(
  index,
  (await readFile(index, "utf8")).replace(
    "</body>",
    '<aside><button id="keep-storage">Keep offline data</button> <output id="storage-status">Browser eviction or data removal can delete local-only work.</output> <form id="session-login" method="post"><label>Username <input name="username" disabled autocomplete="username" required></label> <label>Password <input name="password" disabled type="password" autocomplete="current-password" required></label> <button disabled>Sign in</button></form><button id="session-logout" hidden>Sign out</button> <output id="session-status" aria-live="polite"></output><section id="session-library"></section><template id="library-controls"><label>Saved account and library <select id="saved-account" disabled><option value="">Choose a saved account</option></select></label> <h2>Confirmed library items</h2><pre id="replica-items" aria-label="First 256 confirmed items"></pre><button id="replica-create" disabled>Create folder</button> <output id="replica-status" aria-live="polite"></output></template></aside><script type="module" src="./offline.js"></script>\n</body>',
  ),
);
await writeFile(
  new URL("offline.js", app),
  'import {bootOffline} from "./web.js"; import {mountSession} from "./session-ui.js"; await mountSession(await bootOffline());\n',
);
const digest = (data) => createHash("sha256").update(data).digest("base64");
const assets = await Promise.all(
  [...names, ...modules, "offline.js"].map(async (path) => ({
    path,
    integrity: "sha256-" + digest(await readFile(new URL(path, app))),
  })),
);
assets.push({
  path: "./",
  integrity: assets.find((asset) => asset.path === "index.html").integrity,
});
const version = createHash("sha256")
  .update(JSON.stringify(assets))
  .digest("hex");
const worker = stripTypeScriptTypes(
  await readFile(new URL("src/service-worker.ts", import.meta.url), "utf8"),
);
await writeFile(
  new URL("sw.js", app),
  worker +
    "\nregisterAppCache(self," +
    JSON.stringify({ assets, version }) +
    ");\n",
);
