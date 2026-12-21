// Run with node tests/contracts/capture-receipt.mjs. Use the browser Wasm
// bindings and a fresh in-memory server without opening a network listener.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { browserStoreBinary } from "../platform/web-offline/wasm.mjs";

// CI reuses the bindings produced by the browser package's pretest script.
if (!process.argv.includes("--use-built-wasm"))
  await import("../platform/web-offline/build.mjs");

const { default: initialize, CapturePlan } =
  await import("../../target/browser-store/openpaper_browser.js");
await initialize({ module_or_path: browserStoreBinary() });

const output = execFileSync(
  "cargo",
  [
    "test",
    "--locked",
    "-p",
    "openpaper-server",
    "--test",
    "protocol_faults",
    "--",
    "--exact",
    "plaintext::routed_capture_replays_exact_frame_and_charges_once_per_request",
    "--nocapture",
  ],
  {
    cwd: new URL("../../", import.meta.url),
    env: { ...process.env, OPENPAPER_TEST_CAPTURE_INTEROP: "1" },
    encoding: "utf8",
  },
);
const exchanges = [...output.matchAll(/^capture-interop (.+)$/gm)];
assert.equal(exchanges.length, 1);
const { begin, changed, first, retry } = JSON.parse(exchanges[0][1]);
assert.equal(first, retry);
assert.notEqual(begin, changed);
assert.deepEqual(JSON.parse(begin), JSON.parse(changed));

const destination = JSON.stringify(JSON.parse(begin).payload.Capture.Begin.destination);
const encoder = new TextEncoder();
const original = new CapturePlan(encoder.encode(begin), destination);
const reformatted = new CapturePlan(encoder.encode(changed), destination);
try {
  const receipt = encoder.encode(retry);
  original.verify_receipt(encoder.encode(first));
  original.verify_receipt(receipt);
  assert.throws(() => reformatted.verify_receipt(receipt), /does not match/);
} finally {
  original.free();
  reformatted.free();
}
