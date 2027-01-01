import { packageModules } from "./package-modules.mjs";
// Package the accepted reader with a content-addressed service-worker manifest.
import { execFileSync } from "node:child_process";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import {
  appendFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const proof = process.argv.includes("--proof");
const app = new URL(
  proof ? "target/offline-reader-proof/" : "target/offline-reader/",
  root,
);
await rm(app, { recursive: true, force: true });
await mkdir(app, { recursive: true });
let names;
if (proof) {
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL("crates/ui/build-reader.mts", root))],
    { stdio: "inherit" },
  );
  const source = new URL("crates/ui/dist/", root);
  names = (await readdir(source, { recursive: true, withFileTypes: true }))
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
  const index = new URL("index.html", app);
  await writeFile(
    index,
    (await readFile(index, "utf8")).replace(
      "</body>",
      '<aside><button id="keep-storage">Keep offline data</button> <output id="storage-status">Browser eviction or data removal can delete local-only work.</output> <form id="session-login" method="post"><label>Username <input name="username" disabled autocomplete="username" required></label> <label>Password <input name="password" disabled type="password" autocomplete="current-password" required></label> <button disabled>Sign in</button></form><button id="session-logout" hidden>Sign out</button> <output id="session-status" aria-live="polite"></output><section id="session-library"></section><template id="library-controls"><label>Saved account and library <select id="saved-account" disabled><option value="">Choose a saved account</option></select></label> <button id="download-articles" disabled>Download articles</button> <output id="download-status" aria-live="polite"></output><section id="offline-articles" aria-label="Offline articles"></section><h2>Confirmed library items</h2><pre id="replica-items" aria-label="First 256 confirmed items"></pre><button id="replica-create" disabled>Create folder</button> <output id="replica-status" aria-live="polite"></output></template></aside><script type="module" src="./offline.js"></script>\n</body>',
    ),
  );
} else {
  const icons = [
    "openpaper-192.png",
    "openpaper-512.png",
    "openpaper-maskable.png",
    "apple-touch-icon.png",
  ];
  const fonts = ["dm-sans", "newsreader"];
  names = [
    "index.html",
    "reader.css",
    "reader-dependencies.txt",
    "manifest.webmanifest",
    ...icons,
    ...fonts.map((font) => font + ".woff2"),
  ];
  await cp(
    new URL("manifest.webmanifest", import.meta.url),
    new URL("manifest.webmanifest", app),
  );
  for (const file of icons)
    await cp(new URL(file, import.meta.url), new URL(file, app));
  await cp(
    new URL("offline-index.html", import.meta.url),
    new URL("index.html", app),
  );
  await cp(new URL("reader.css", import.meta.url), new URL("reader.css", app));
  await appendFile(
    new URL("reader.css", app),
    await readFile(new URL("library-layout.css", import.meta.url)),
  );
  await appendFile(
    new URL("reader.css", app),
    await readFile(new URL("fonts.css", import.meta.url)),
  );
  const notices = new URL("reader-dependencies.txt", app);
  await cp(new URL("licenses/reader-dependencies.txt", root), notices);
  for (const font of fonts) {
    const file = font + ".woff2";
    await cp(new URL(file, import.meta.url), new URL(file, app));
    await appendFile(
      notices,
      "\n\n" +
        (await readFile(new URL(font + ".txt", import.meta.url), "utf8")),
    );
  }
}
await appendFile(
  new URL("reader.css", app),
  await readFile(new URL("articles.css", import.meta.url)),
);
if (!proof) {
  for (const sheet of [
    "folio-icons",
    "folio-library",
    "folio-reader",
    "folio-notes",
  ])
    await appendFile(
      new URL("reader.css", app),
      await readFile(new URL(sheet + ".css", import.meta.url)),
    );
}
const sources = await packageModules(app, [
  "web",
  "session-ui",
  "article-search-worker",
  "article-summary-worker",
  "notes-library-worker",
  ...(proof ? [] : ["appearance"]),
]);
const generated = ["openpaper_browser.js", "openpaper_browser_bg.wasm"];
const modules = [...sources, ...generated];
for (const name of generated)
  await cp(new URL("target/browser-store/" + name, root), new URL(name, app));
await writeFile(
  new URL("offline.js", app),
  (proof
    ? ""
    : 'import {mountAppearance} from "./appearance.js"; mountAppearance();\n') +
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
if (!proof) {
  // The server inventory names real files only. The worker caches both root aliases.
  const inventory = assets.filter(({ path }) => path !== "./");
  inventory.push({
    path: "sw.js",
    integrity: "sha256-" + digest(await readFile(new URL("sw.js", app))),
  });
  await writeFile(
    new URL("reader-assets.json", app),
    JSON.stringify(inventory) + "\n",
  );
}
