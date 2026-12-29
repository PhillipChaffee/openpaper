import { URL } from "node:url";
// Package each browser's background entry point and local Wasm with the popup.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
const root = new URL("../../", import.meta.url);
for (const engine of ["chrome", "firefox"]) {
  const output = new URL("target/extension/" + engine + "/", root);
  await mkdir(output, { recursive: true });
  await cp(new URL("browser/extension/", root), output, { recursive: true });
  for (const file of ["openpaper_browser.js", "openpaper_browser_bg.wasm"])
    await cp(
      new URL("target/browser-store/" + file, root),
      new URL(file, output),
    );
  for (const name of [
    "storage",
    "web",
    "extension-page",
    "native",
    "extension-capture",
  ]) {
    const ts = await readFile(
      new URL("src/" + name + ".ts", import.meta.url),
      "utf8",
    );
    const js = stripTypeScriptTypes(ts)
      .replace(
        '"../../../target/browser-store/openpaper_browser"',
        '"./openpaper_browser.js"',
      )
      .replaceAll('"./storage"', '"./storage.js"')
      .replaceAll('"./web"', '"./web.js"');
    await writeFile(new URL(name + ".js", output), js);
  }
  const manifest = {
    manifest_version: 3,
    name: "Openpaper capture",
    version: "0.1.0",
    permissions: ["activeTab", "scripting"],
    optional_permissions: ["nativeMessaging"],
    action: { default_popup: "popup.html" },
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
              data_collection_permissions: { required: ["none"] },
            },
          },
        }
      : {}),
  };
  await writeFile(
    new URL("manifest.json", output),
    JSON.stringify(manifest, null, 2) + "\n",
  );
}
