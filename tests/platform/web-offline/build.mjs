// Generate the bindings consumed by the browser edit entry point.
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  renameSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../../../", import.meta.url));
const run = (command, args) =>
  execFileSync(command, args, { cwd, stdio: "inherit" });
run("cargo", [
  "build",
  "--locked",
  "--release",
  "-p",
  "openpaper-browser",
  "--target-dir",
  "target",
  "--target",
  "wasm32-unknown-unknown",
]);
const stage = mkdtempSync(join(tmpdir(), "openpaper-browser-bindings-"));
const destination = join(cwd, "target", "browser-store");
try {
  run("wasm-bindgen", [
    "--target",
    "web",
    "--out-dir",
    stage,
    "target/wasm32-unknown-unknown/release/openpaper_browser.wasm",
  ]);
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(stage)) {
    const temporary = join(destination, name + "." + process.pid + ".tmp");
    copyFileSync(join(stage, name), temporary);
    renameSync(temporary, join(destination, name));
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
