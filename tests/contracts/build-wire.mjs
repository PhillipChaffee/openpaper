// Build the production WebAssembly decoder used by browser-boundary integration tests.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const search = process.argv[2] === "search";
const packageName = search ? "openpaper-search" : "openpaper-core";
const root = fileURLToPath(new URL("../../", import.meta.url));
const run = (command, args) =>
  execFileSync(command, args, { cwd: root, stdio: "inherit" });
run("cargo", [
  "build",
  "--locked",
  "-p",
  packageName,
  "--lib",
  "--release",
  "--target-dir",
  "target",
  "--target",
  "wasm32-unknown-unknown",
]);
const stage = mkdtempSync(join(tmpdir(), "openpaper-wire-bindings-"));
const destination = join(root, "target", search ? "search-browser" : "wire-browser");
try {
  run("wasm-bindgen", [
    "--target",
    "web",
    "--out-dir",
    stage,
    "target/wasm32-unknown-unknown/release/" + packageName.replace("-", "_") + ".wasm",
  ]);
  mkdirSync(destination, { recursive: true });
  // Typechecking and tests may build this same locked artifact concurrently.
  for (const name of readdirSync(stage)) {
    const temporary = join(destination, name + "." + process.pid + ".tmp");
    copyFileSync(join(stage, name), temporary);
    renameSync(temporary, join(destination, name));
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
