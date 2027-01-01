import { URL } from "node:url";
// Package each browser's background entry point and local Wasm with the popup.
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { packageModules } from "./package-modules.mjs";
const root = new URL("../../", import.meta.url);
for (const engine of ["chrome", "firefox"]) {
  const output = new URL("target/extension/" + engine + "/", root);
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await cp(new URL("browser/extension/", root), output, { recursive: true });
  for (const file of ["popup.html", "saved-page.html"]) {
    const htmlPath = new URL(file, output);
    const html = await readFile(htmlPath, "utf8");
    await writeFile(
      htmlPath,
      html.replace('href="../glue/fonts.css"', 'href="./fonts.css"'),
    );
  }
  for (const file of ["openpaper_browser.js", "openpaper_browser_bg.wasm"])
    await cp(
      new URL("target/browser-store/" + file, root),
      new URL(file, output),
    );
  for (const file of [
    "fonts.css",
    "dm-sans.woff2",
    "dm-sans.txt",
    "newsreader.woff2",
    "newsreader.txt",
  ]) {
    await cp(new URL(file, import.meta.url), new URL(file, output));
  }
  await packageModules(output, [
    "popup",
    "background",
    "saved-page",
    "extension-passage",
  ]);
  const icons = {};
  for (const size of [16, 32, 48, 128]) {
    const name = "openpaper-" + size + ".png";
    await cp(new URL("icons/" + name, import.meta.url), new URL(name, output));
    icons[size] = name;
  }
  const manifest = {
    manifest_version: 3,
    name: "Openpaper capture",
    version: "0.1.0",
    permissions: ["activeTab", "scripting"],
    optional_permissions: ["nativeMessaging"],
    icons,
    action: { default_popup: "popup.html", default_icon: icons },
    content_security_policy: {
      extension_pages:
        "script-src 'self' 'wasm-unsafe-eval'; object-src 'none'",
    },
    background:
      engine === "chrome"
        ? { service_worker: "background.js", type: "module" }
        : { scripts: ["background.js"], type: "module" },
    ...(engine === "firefox"
      ? {
          browser_specific_settings: {
            gecko: {
              id: "capture@openpaper.local",
              strict_min_version: "140.0",
              data_collection_permissions: {
                required: ["none"],
                optional: ["browsingActivity", "websiteContent"],
              },
            },
            gecko_android: { strict_min_version: "142.0" },
          },
          incognito: "not_allowed",
        }
      : {}),
  };
  await writeFile(
    new URL("manifest.json", output),
    JSON.stringify(manifest, null, 2) + "\n",
  );
}
