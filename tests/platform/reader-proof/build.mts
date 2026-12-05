// Exercise an incremental build after an asset disappears from the sources.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";

const builder = fileURLToPath(new URL("../../../crates/ui/build-reader.mts", import.meta.url));
const output = fileURLToPath(new URL("../../../crates/ui/dist/", import.meta.url));
const build = () => execFileSync(process.execPath, [builder], { stdio: "inherit" });
build();
const obsolete = mkdtempSync(output + "obsolete-");
build();
assert.equal(existsSync(obsolete), false, "incremental build retained an obsolete output");
assert.ok(existsSync(output + "openpaper_ui_bg.wasm"));
