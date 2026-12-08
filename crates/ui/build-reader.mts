// Build the static frontend used by the installed app and standalone browser.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const path = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));
execFileSync("cargo", ["build", "--locked", "--release", "--target", "wasm32-unknown-unknown", "-p", "openpaper-ui"], { cwd: root, stdio: "inherit" });
rmSync(path("dist"), { recursive: true, force: true });
mkdirSync(path("dist"), { recursive: true });
execFileSync("wasm-bindgen", ["--target", "web", "--out-dir", path("dist"), path("../../target/wasm32-unknown-unknown/release/openpaper_ui.wasm")], { stdio: "inherit" });
for (const name of ["index.html", "reader.css", "captured-reader.js", "reading-position.js"]) copyFileSync(path(name), path("dist/" + name));
cpSync(path("assets"), path("dist/assets"), { recursive: true });
copyFileSync(path("reader.ts"), path("dist/reader.js"));
copyFileSync(path("../../licenses/reader-dependencies.txt"), path("dist/reader-dependencies.txt"));
